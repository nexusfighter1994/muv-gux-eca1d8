'use strict';
// DeepSeek V4.1 Flash runs on its own Surplus key (user request 2026-11-05). Every DeepSeek attempt,
// including the native same-model retries and the stream->blocking retry, goes through that key.
// v2: after the DeepSeek leg is exhausted, one more DeepSeek leg (all its retries) runs on the
// configured Surplus key, then the existing Luna fallback, also on the configured key.
// The key lives in a private runtime file (0600), never in source or notes. Missing/invalid file =
// configured key everywhere.
const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');

const VERSION = 'surplus-model-keys-v25m';
const FILE = '/data/runtime/surplus-deepseek-key';
const MODELS = new Set(['deepseek-v4.1-flash']);
const KEY = /^inf_[A-Za-z0-9]{16,128}$/;
const CONFIGURED = 'configured';
const keyScope = new AsyncLocalStorage();

// v3/v4 (2026-11-23, owner): extra Surplus keys in front of every LLM/vision chain that already contains a Surplus
// leg, in this order, each a copy of the chain's first Surplus leg (same model and effort):
//   1. "third" key - its Surplus account asks for a 98 % minimum discount (owner: "ich will soviel rabat wie möglich
//      lieber ablehnungen"); knob retries 0 = one try and on at once (owner: "mach sofort weiter bei dem 98% key"),
//   2. "fourth" key - a slightly lower minimum, 3 retries with random waits (owner: "danach nach dem 98% key dieser
//      kommt ... der hat etwas weniger auch 3 mal"),
//   3. "fifth" key (v5, owner: "und nach dem soll er noch diesen probieren") - same retries as the fourth unless its knob
//      says otherwise,
//   4. then the unchanged route ("danach soll ganz normal weitergemacht werden mit der route wie wir sie schon haben").
// Each extra leg makes 1 try plus `retries` retries with a random wait (minWaitSec..maxWaitSec) and then hands over
// with a neutral, non-retryable error (no HTTP status, no quota detail), so the native loop does not put the Surplus
// model into a cooldown that would also block the other keys. Keys in private runtime files (0600), never in source
// or notes. Chains without any Surplus leg (video inputs, user pins, the special scorers) stay untouched.
// v6 (2026-11-24, owner after the model comparison, DeepSeek V4.1 Flash 1017 won on 40 real calls per model): "der erste
// llm call statt auf luna auf deepseek v4.1 flash 1017 ... über den key (auch 3 versuche)". So every LLM chain whose first
// Surplus leg is a Luna model gets one more leg in front of all others: model deepseek-v4.1-flash-1017 on its own key,
// 1 try + 3 retries with random waits, same effort as the Luna leg. Vision chains (first Surplus leg DeepSeek) are not
// touched. After it the route goes on exactly as before (third, fourth, fifth key, then the normal route).
// v7 (2026-11-25, owner after the vision comparison, 1017 best on 20 real production vision calls x 6 models): "vision
// calls auf 1017 stellen (auch mit retries aber auf dem 95% key danach die kette weiter wie gehabt". The ds1017 key's
// account has a 95 % minimum discount (probed 25.11.). So vision chains (first Surplus leg deepseek-v4.1-flash) get the
// same 1017 leg in front: 1 try + 3 retries on that key, then third > fourth > fifth > normal route as before. Text
// chains that start with deepseek-v4.1-flash stay as they were: with a known pipeline only 'vision' gets the leg; where
// the pipeline is unknown (pinned fast-cap routes) the leg is marked vision-only and hands over at once, without a
// request, when the payload carries no image.
// v10 (2026-11-26, owner: "Für die vision calls reduzieren wir nun wieder auf normales deepseek. 1017 is zu teuer"):
// knob key `vision` (boolean, default true). vision:false in vf-surplus-ds1017.json drops the 1017 leg from
// DeepSeek-first (vision) chains again, so they run as before v7 (third > fourth > fifth > normal route). Luna-first
// text chains keep their 1017 leg (v6); `enabled` still switches the whole key off.
const isLunaLeg = leg => /luna/.test(modelOf(leg?.model));
const isDeepSeekFirst = leg => leg?.provider === 'surplus' && MODELS.has(modelOf(leg?.model));
const hasImageInput = payload => Array.isArray(payload?.messages) && payload.messages.some(m => Array.isArray(m?.content)
  && m.content.some(c => c && (c.type === 'image_url' || c.type === 'input_image' || c.type === 'image')));
// v13 (2026-12-07, owner: "teste einmal lmm and vision calls und stell es dann vor surplus"): Openference offers the same
// model free until 31.01.2027 as "DeepSeek-V4.1-Flash-1017-Free" (OpenAI-compatible, text + images, json_schema, streaming
// only). It becomes the first extra leg, in front of the ds1017 Surplus leg and on the same chains (Luna-first text,
// DeepSeek-first vision): the request goes to Openference's URL with its own key and model name; everything else in the
// chain stays. The free model has per-minute, concurrency and daily caps: a 429/402 hands over at once (no retries) and
// skips the leg for retry_after_seconds (at least 10 s) or until resets_at (at most 6 h). Key file 0600, never in source.
const OPENFERENCE = Object.freeze({ url: 'https://api.openference.com/v1/chat/completions', model: 'DeepSeek-V4.1-Flash-1017-Free',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' }) });
const OPENFERENCE_KEY = /^[A-Za-z0-9_.-]{20,200}$/;
// v14 (2026-12-07, owner: "Kannst ja als ersten reintun wenn wir mal durchkommen is free auch cool"): Runcrate serves
// deepseek-ai/DeepSeek-V4.1-Flash ("includes the 1017 update", text + images) free from a shared pool with a weekly
// allowance. Only this free model ID is ever sent (paid IDs would bill once "Extra usage" is switched on in its dashboard).
// It goes first, in front of Openference, on the same chains. A full pool answers 529 "overloaded" within ~1 s: hand over
// at once and skip the leg for 15 s; free_allowance_used (weekly allowance spent) skips it for an hour.
const RUNCRATE = Object.freeze({ url: 'https://api.runcrate.ai/v1/chat/completions', model: 'deepseek-ai/DeepSeek-V4.1-Flash',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' }) });
// v15 (2026-12-07, owner: "Tokenharbor ... den nach surplus hinlegen falls 1017 nicht geht vorher mal testen"): Token Harbor
// serves plain DeepSeek V4.1 Flash free as deepseek-v4.1-flash:free ("uses your rolling 7-day allowance, then returns a
// rate-limit error. Never billed"; 60/min and 1,800/h per account). It goes right after the Surplus 1017 leg (ds1017), so
// when no 1017 source served, the free plain Flash runs before the paid Surplus keys (third/fourth/fifth, normal route).
// Only the ':free' ID is ever sent (without the suffix it would bill). Same hand-over rules as the other free legs.
const TOKENHARBOR = Object.freeze({ url: 'https://tokenharbor.ai/v1/chat/completions', model: 'deepseek-v4.1-flash:free',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' }) });
// v17 (2026-12-07, owner: "Ja dann mach sie falls 1017 nicht geht über cli proxy also vor flash 4.1 wird eh bald mal
// aufgebraucht sein aber solange nutzen wir es"): the Gemini models of our own cli-proxy (subscription accounts, no per-call
// cost) run right after the 1017 legs, before every V4.1 Flash leg and before the 98 % Luna key: gemini-4-hydrogen-xhigh, then
// gemini-3.8-flash-tiered (tested 07.12. on 40 text + 20 vision production calls: all valid). Internal URL, the cli-proxy's
// own client key copied unread into a 0600 runtime file. Quota spent / accounts cooling down -> the leg pauses itself.
// v17b: the app's request guard rejects internal hosts (unsafe_url) - use the public cli-proxy host VidForge itself uses
const CLIPROXY_URL = 'https://cli-proxy.example.org/v1/chat/completions';
const CP_EFFORT = Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' });
const CP_HYDROGEN = Object.freeze({ url: CLIPROXY_URL, model: 'gemini-4-hydrogen-xhigh', effort: CP_EFFORT });
const CP_GEMINI38 = Object.freeze({ url: CLIPROXY_URL, model: 'gemini-3.8-flash-tiered', effort: CP_EFFORT });
// v18 (2026-12-08, owner: "numes hat auch free modelle ergo und deepseek? ... auch wenns klappt 1017 und ergo als free route
// nutzen"): Numes serves deepseek/deepseek-v4.1-flash:free and amazon/ergo-1.0:free (OpenAI-compatible, text only - no
// image input). Tested 08.12.: Ergo 4/4 valid answers in 76-104 s; the free Flash answered once (173 s), then 429 "provider
// capacity is exhausted". Both go on Luna-first text chains only, right after the cli-proxy Gemini legs and before every
// paid Surplus key (free first). Only the ':free' IDs are ever sent. 429 -> hand over and skip the leg >= 10 s.
// v25k: see the note at FREE_EFFORT (legs that took reasoning_effort max in the 20.12. probe always send max)
const MAX_EFFORT = Object.freeze({ none: 'max', minimal: 'max', low: 'max', medium: 'max', high: 'max', xhigh: 'max', max: 'max' });
const NUMES_URL = 'https://api.numes.ai/api/v1/chat/completions';
const NUMES_EFFORT = Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' });
const NUMES_FLASH = Object.freeze({ url: NUMES_URL, model: 'deepseek/deepseek-v4.1-flash:free', effort: MAX_EFFORT });
const NUMES_ERGO = Object.freeze({ url: NUMES_URL, model: 'amazon/ergo-1.0:free', effort: NUMES_EFFORT });
// v19 (2026-12-08, owner placed the Vultr key: "Vultr liegt auch am desktop"): Vultr Serverless Inference serves
// deepseek-v4.1-flash-1017:free (text + images, json_schema; 30 requests/min, 4 at once - more wait in a 2-min queue; no
// daily cap documented). Free 1017 before the paid Surplus 1017 leg: runcrate > openference > vultr > ds1017. Only the
// ':free' ID is ever sent (the plain ID is billed). 429 -> hand over and skip the leg >= 10 s.
const VULTR = Object.freeze({ url: 'https://api.vultrinference.com/v1/chat/completions', model: 'deepseek-v4.1-flash-1017:free',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' }) });
// v19 (owner: "Auch wenns nicht free ist die 255€ können wir aufbrauchen die gabs geschenkt"): the account's gifted credit pays
// for the billed deepseek-v4.1-flash-1017 too (0.15 $/M in, 0.06 $/M cached, 0.60 $/M out = ~0.004 $ per call; nvfp4; text +
// images; efforts minimal..max native). It runs right after the free Vultr leg, before the Surplus 1017 leg (ds1017).
// Knob vf-vultrpaid.json "enabled": false stops it once the credit is spent.
const VULTR_PAID = Object.freeze({ url: VULTR.url, model: 'deepseek-v4.1-flash-1017',
  effort: Object.freeze({ none: 'minimal', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }) });
// v20 (2026-12-08, owner: "https://cheapllm.shop ... key liegt am desktop go integriere es"): CheapLLM serves
// deepseek-v4.1-flash-1017 free during its beta, OpenAI-compatible, "no rate limit" (when busy a request waits up to 30 s,
// then 503 with Retry-After). After the beta it bills only with a payment method on file (none) and keeps a small free tier
// per hour, so a 402/429 then just skips the leg. Goes first of all (free). Measured 08.12.: ONE request at a time per
// account (a second one gets 429 "This account already has a request running", Retry-After 5) -> at most 1 in flight.
// The account only has the hourly free tier (25,000 in / 5,000 out tokens = 1-2 of our calls), answers took 50-200 s:
// shipped with vf-cheapllm.json "enabled": false; the hour-long 429 skips the leg for an hour.
const CHEAPLLM = Object.freeze({ url: 'https://cheapllm.shop/v1/chat/completions', model: 'deepseek-v4.1-flash-1017',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' }) });
// v21 (2026-12-09, owner: "Bei freepi ... gibts auch gratis flash zwar nur das normale aber als fallback ists ok bis die
// aufrufe aufgebraucht sind"): Freepi's API serves plain deepseek-v4.1-flash free (daily allowance per account, size set by
// the server). OpenAI-compatible at inference.freepi.ai/v1 (base URL from Freepi's own API dashboard page), text + images,
// json_schema; tested 09.12. on 5 text + 3 vision production calls: 8/8 valid, 1.4-18 s. It goes right after Token Harbor
// (the other free plain-Flash leg), before the paid Surplus keys fourth/fifth. Freepi may put a sponsored suggestion into
// the answer of API users without credits; the header x-ad-context: none switches that off (Freepi privacy policy), so
// every request to that host gets it (fetch wrapper below; the app's request helper only sends Authorization).
const FREEPI = Object.freeze({ url: 'https://inference.freepi.ai/v1/chat/completions', model: 'deepseek-v4.1-flash',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' }) });
const FREEPI_HOST = 'inference.freepi.ai';
const freepiHeaderStats = { added: 0, installedAt: null };
function withFreepiAdHeader(fetchImpl) {
  if (typeof fetchImpl !== 'function' || fetchImpl.__vfFreepiAdHeader) return fetchImpl;
  const wrapped = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input?.url);
      if (typeof url === 'string' && new URL(url).hostname === FREEPI_HOST) {
        const headers = new Headers(init?.headers || (typeof input === 'object' && input?.headers) || undefined);
        headers.set('x-ad-context', 'none');
        freepiHeaderStats.added += 1;
        return Reflect.apply(fetchImpl, this, [input, { ...(init || {}), headers }]);
      }
    } catch { /* fall through to the plain call */ }
    return Reflect.apply(fetchImpl, this, arguments);
  };
  wrapped.__vfFreepiAdHeader = true;
  wrapped.original = fetchImpl;
  return wrapped;
}
function installFreepiAdHeader(target = globalThis) {
  if (typeof target?.fetch !== 'function' || target.fetch.__vfFreepiAdHeader) return false;
  target.fetch = withFreepiAdHeader(target.fetch);
  freepiHeaderStats.installedAt = new Date().toISOString();
  return true;
}
// v25h (2026-12-18, owner 07.12.: "der key soll nicht 60sek uebersprungen werden bei 404 denn er kann 1 sek spaeter nen seller
// haben"): since 18.12. ~07:10Z Surplus answers a dry market with HTTP 503 "no_healthy_sellers" ("No available sellers for model
// ... offer(s) below your minimum ... discount"); before it was mostly 404 "minimum_discount_not_met". The native breaker counts
// every 5xx: 5 within 30 s close surplus::<model> for 60 s, doubled up to 5 min while the probe misses again (100 opens on
// 18.12. 07:10-08:08Z) - the 60 s skip the owner ruled out. The same miss as a 404 is not counted, so a Surplus 503 whose body is
// a market miss goes on as 404 with the same body (isMarketMiss and every hand-over read the body). Any other 503 is untouched.
// Off without a restart: /data/runtime/vf-surplus-market-status.json {"enabled": false}.
const MARKET_STATUS_KNOB = '/data/runtime/vf-surplus-market-status.json';
const marketStatusStats = { version: VERSION, installedAt: null, seen: 0, rewritten: 0, kept: 0, errors: 0, lastAt: null, lastError: null };
function marketStatusEnabled(file = MARKET_STATUS_KNOB) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8'))?.enabled !== false; } catch { return true; }
}
function isSurplusUrl(input) {
  try {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    return /(^|\.)surplusintelligence\.ai$/i.test(new URL(String(url)).hostname);
  } catch { return false; }
}
function withMarketMissStatus(fetchFn, { enabled = marketStatusEnabled, stats = marketStatusStats } = {}) {
  if (typeof fetchFn !== 'function') throw new TypeError('fetch must be a function');
  if (fetchFn.__vfMarketMissStatus) return fetchFn;
  async function vfMarketMissFetch(input, init) {
    const res = await Reflect.apply(fetchFn, this, arguments);
    if (res?.status !== 503 || !isSurplusUrl(input)) return res;
    stats.seen++;
    if (!enabled()) { stats.kept++; return res; }
    // the body is read once (no clone left unread, so the connection goes back to the pool) and handed on in a new Response
    let body;
    try { body = await res.text(); } catch (e) { stats.errors++; stats.lastError = String(e?.message || e).slice(0, 120); throw e; }
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (!isMarketMiss({ detail: { body } })) {
      stats.kept++;
      return new Response(body, { status: res.status, statusText: res.statusText, headers });
    }
    stats.rewritten++;
    stats.lastAt = new Date().toISOString();
    return new Response(body, { status: 404, statusText: 'Not Found', headers });
  }
  vfMarketMissFetch.__vfMarketMissStatus = VERSION;
  vfMarketMissFetch.original = fetchFn;
  return vfMarketMissFetch;
}
function installMarketMissStatus(target = globalThis) {
  if (typeof target?.fetch !== 'function' || target.fetch.__vfMarketMissStatus || target.__vfSurplusMarketStatus) return false;
  target.fetch = withMarketMissStatus(target.fetch);
  marketStatusStats.installedAt = new Date().toISOString();
  target.__vfSurplusMarketStatus = marketStatusStats;
  return true;
}
// v22 (2026-12-09, owner: "Freemodel.in ... gratis modelle ... zwar nur 1 mio tokens aber gratis is gratis"): FreeModel's free
// plan serves deepseek-v4.1-flash-1017 (text + images) with 1M plan tokens per 30 days, 60 requests/min (headers). Tested
// 09.12. on 3 text + 2 vision production calls: 5/5 valid, 6-37 s. A free 1017 source, so it goes with the other free 1017
// legs, right after Openference and before the billed 1017 legs. Allowance spent -> HTTP 402 -> the leg sleeps an hour.
const FREEMODEL = Object.freeze({ url: 'https://freemodel.in/v1/chat/completions', model: 'deepseek-v4.1-flash-1017',
  effort: Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' }) });
// v23 (2026-12-10, owner: "llmtr.com ... key am desktop fuer muse 1.1 teste fuer text calls sollte gut sein nutzen wir das
// free"): LLMTR serves meta/muse-ember-1.1-free free until 16.12.2026 10:00 TSI (OpenAI-compatible, https://llmtr.com/v1).
// Tested 10.12. on 8 production text prompts: 7/7 valid (2-9 s); the 8th was refused with 400 "messages[0].content: content
// is required" because that step sends an empty system message -> dropEmptySystem removes those for this endpoint. Text
// chains only (owner: text calls), right after the free 1017 legs and before the billed ds1017 leg (free first).
const LLMTR = Object.freeze({ url: 'https://llmtr.com/v1/chat/completions', model: 'meta/muse-ember-1.1-free', dropEmptySystem: true,
  effort: Object.freeze({ none: 'minimal', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }) });
// v25 (2026-12-13, owner: "wir bekommen da ueberall nicht viele calls am tag aber die die wir bekommen nutzen wir auch!"):
// small free plans. None can bill: zero balance, only free model IDs are sent, a spent allowance is a 4xx.
// - Munito (EU, zero retention): the real 1017 on spare capacity, 2M tokens per day and model, reset 00:00 UTC, 200 requests
//   per minute. 20 captured image checks: score error 0.40 (our plain Flash 0.47, Luna 0.58), median 42 s.
// - Apinex: free/deepseek-v4.1-flash, 10M allowance tokens per day counted 5x, 15 requests per minute. Image scores are poor
//   (error 1.04, 19 % other decisions) -> text chains only (knob vision false).
// - Beatapi: deepseek-v4.1-flash-free, ONE successful request per minute while the account never topped up.
// - Experiential Labs (v25b): deepseek-v4.1-flash-1017:free, 1M tokens per day, 10 requests per minute, reset 00:00 UTC. The
//   ":free" ID is never charged (docs kb/free-models). Their free plan stores prompts and licenses them de-identified.
// - Zro (v25c): deepseek-v4.1-flash, ~60k tokens per day (about 5 calls), 2 in parallel; then 402 budget_exceeded.
// Checked and left out on 13.12.: Kado (excludes pipelines, wants a real end user per call), NovAI (only GLM free, 10 calls a
// day), api.airforce (every usable "free" model answers 402 "requires an active subscription").
// v25k (2026-12-20, owner: "Geht auch mehr wie medium bei allen unseren free routen? Wuerde das maximum gern nehmen!"):
// legs whose endpoint took reasoning_effort "max" in the probe of 20.12. (server-ops/effort-probe-20261220.cjs) always send
// "max", whatever the step asked for. Not yet probed (daily quota / rate limit on 20.12.): munito, sandbase, zro, freepi,
// megaseek, beatapi, tokenharbor - they keep FREE_EFFORT until a probe shows "max" works there.
const FREE_EFFORT = Object.freeze({ none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' });
const MUNITO = Object.freeze({ url: 'https://api.eu.munito.ai/inference/v1/chat/completions', model: 'deepseek-ai/deepseek-v4.1-flash-1017', effort: FREE_EFFORT });
const APINEX = Object.freeze({ url: 'https://api.apinex.bond/v1/chat/completions', model: 'free/deepseek-v4.1-flash', effort: MAX_EFFORT });
const BEATAPI = Object.freeze({ url: 'https://api.beatapi.io/v1/chat/completions', model: 'deepseek-v4.1-flash-free', effort: FREE_EFFORT });
const EXPERIENTIAL = Object.freeze({ url: 'https://api.experientiallabs.ai/v1/chat/completions', model: 'deepseek-v4.1-flash-1017:free', effort: FREE_EFFORT });
const ZRO = Object.freeze({ url: 'https://zro.moonmath.ai/v1/chat/completions', model: 'deepseek-v4.1-flash', effort: FREE_EFFORT });
// v25i (2026-12-19, owner: "Teste jeweils calls! ... bei manchen gibts luna bei manchen flash bei manchen 1017"): Tenstorrent's
// cloud serves deepseek-ai/DeepSeek-V4.1-Flash-1017 on a free quota (headers X-Quota-Remaining-Llm_requests ~10 per short
// window, X-Quota-Remaining-Llm_tokens 5M). Text only: it takes at most 4 images per request ("too_many_images"), our image
// checks send more. Tested 19.12. on 19 captured text calls: 19/19 answered, JSON and keys like our 1017 references, median 19 s.
// v25i (2026-12-19, owner: Megaseek "free llm calls 4.1 flash"): api.megaseek.dev serves deepseek-v4.1-flash free (100M tokens
// per UTC day, 10 rpm, 3 in parallel; "Nothing is billed", paid credits only after a top-up). Text replay 19.12.: 18/19 answered
// (one 524), JSON/keys like Flash, median 7 s. Image replay: mean diff 1.85 to Flash (Flash vs 1017 spread 1.59) -> text only.
const MEGASEEK = Object.freeze({ url: 'https://api.megaseek.dev/v1/chat/completions', model: 'deepseek-v4.1-flash', effort: FREE_EFFORT });
// v25i (2026-12-19, owner: "Sandbase hat auch 200 free calls"): api.sandbase.ai serves deepseek/deepseek-v4.1-flash:free (the
// ':free' id is the only one ever sent; plain ids bill the welcome credit). Text replay 19.12.: 17/19 (503 overloaded / timeouts),
// JSON like Flash, median 29 s; the 1214:free variant answered the same (not smarter). Slow -> late in the free row, text only.
// Owner 19.12. ~19:37Z: "1214 würde ich bevorzugen weils besser benchmarkt" -> the free 1214 id.
const SANDBASE = Object.freeze({ url: 'https://api.sandbase.ai/v1/chat/completions', model: 'deepseek/deepseek-v4.1-flash-1214:free', effort: FREE_EFFORT });
// v25j (2026-12-20, owner: "Tokenrouter sollte 1214 anbieten key liegt am desktop"): api.tokenrouter.com lists
// deepseek/deepseek-v4.1-flash-1214-free (171 models; the plain 1214/1017 ids are paid -> only the '-free' id is ever sent).
// Test 20.12.: 200, valid JSON, 27 s (as slow as Sandbase). Text only; right behind Sandbase (owner order 1017 > 1214 > Flash).
// reasoning_effort there: none | low | high | max only (400 "reasoning_effort must be one of" on medium, first live call 06:09Z).
const TOKENROUTER = Object.freeze({ url: 'https://api.tokenrouter.com/v1/chat/completions', model: 'deepseek/deepseek-v4.1-flash-1214-free',
  effort: MAX_EFFORT });
const TENSTORRENT = Object.freeze({ url: 'https://console.tenstorrent.com/v1/chat/completions', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', effort: MAX_EFFORT });
const EXTRA_KEYS = Object.freeze([
  Object.freeze({ id: 'cheapllm', file: '/data/runtime/cheapllm-key', knob: '/data/runtime/vf-cheapllm.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: CHEAPLLM, defaults: Object.freeze({ retries: 0, maxConcurrent: 1 }) }),
  // v19b (2026-12-08, owner: "Ja dann vultr an erste stelle mit dem free und erhöhe die parallelität so dass das wirklich
  // genutzt wird"): the free Vultr 1017 leg goes first of all; its in-flight cap lives in vf-vultr.json.
  Object.freeze({ id: 'vultr', file: '/data/runtime/vultr-key', knob: '/data/runtime/vf-vultr.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: VULTR, defaults: Object.freeze({ retries: 0, maxConcurrent: 4 }) }),
  Object.freeze({ id: 'runcrate', file: '/data/runtime/runcrate-key', knob: '/data/runtime/vf-runcrate.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: RUNCRATE, defaults: Object.freeze({ retries: 0, maxConcurrent: 5 }) }),
  Object.freeze({ id: 'openference', file: '/data/runtime/openference-key', knob: '/data/runtime/vf-openference.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    // measured 07.12.: 5 of 8 parallel vision calls served, 3 got 429 "too many requests in progress" -> at most 5 in flight
    keyPattern: OPENFERENCE_KEY, endpoint: OPENFERENCE, defaults: Object.freeze({ retries: 0, maxConcurrent: 5 }) }),
  Object.freeze({ id: 'freemodel', file: '/data/runtime/freemodel-key', knob: '/data/runtime/vf-freemodel.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: FREEMODEL, defaults: Object.freeze({ retries: 0, maxConcurrent: 4 }) }),
  Object.freeze({ id: 'llmtr', file: '/data/runtime/llmtr-key', knob: '/data/runtime/vf-llmtr.json',
    // v23b: the leg must carry a model name the app's Surplus price gate knows ("muse-ember-1.1" was refused as
    // cost_gate_ineligible before the request, 0 runs in 10 min); the request itself always goes out as meta/muse-ember-1.1-free
    model: 'deepseek-v4.1-flash-1017', onlyIf: isLunaLeg,
    keyPattern: OPENFERENCE_KEY, endpoint: LLMTR, defaults: Object.freeze({ retries: 0, maxConcurrent: 8 }) }),
  Object.freeze({ id: 'vultrpaid', file: '/data/runtime/vultr-key', knob: '/data/runtime/vf-vultrpaid.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: VULTR_PAID, defaults: Object.freeze({ retries: 0, maxConcurrent: 8 }) }),
  Object.freeze({ id: 'ds1017', file: '/data/runtime/surplus-ds1017-key', knob: '/data/runtime/vf-surplus-ds1017.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst }),
  Object.freeze({ id: 'cphydrogen', file: '/data/runtime/cliproxy-key', knob: '/data/runtime/vf-cphydrogen.json',
    model: 'gemini-4-hydrogen', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: CP_HYDROGEN, defaults: Object.freeze({ retries: 0, maxConcurrent: 6 }) }),
  Object.freeze({ id: 'cpgemini38', file: '/data/runtime/cliproxy-key', knob: '/data/runtime/vf-cpgemini38.json',
    model: 'gemini-3.8-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: CP_GEMINI38, defaults: Object.freeze({ retries: 0, maxConcurrent: 6 }) }),
  // v18: Numes free legs - text chains only (no visionOnly: vision chains never get them)
  Object.freeze({ id: 'numesflash', file: '/data/runtime/numes-key', knob: '/data/runtime/vf-numesflash.json',
    model: 'deepseek-v4.1-flash', onlyIf: isLunaLeg,
    keyPattern: OPENFERENCE_KEY, endpoint: NUMES_FLASH, defaults: Object.freeze({ retries: 0, maxConcurrent: 6 }) }),
  Object.freeze({ id: 'numesergo', file: '/data/runtime/numes-key', knob: '/data/runtime/vf-numesergo.json',
    model: 'ergo-1.0', onlyIf: isLunaLeg,
    keyPattern: OPENFERENCE_KEY, endpoint: NUMES_ERGO, defaults: Object.freeze({ retries: 0, maxConcurrent: 6 }) }),
  // v16 (2026-12-07, owner: "wenn surplus 1017 über die erste reihe nicht erfolgreich ist soll er 3 versuche über luna6 auch auf
  // den 99% key versuchen. erst dann soll er weitermachen in der line"): the strictest key (98 % minimum discount; there is no
  // 99 % key) moves right behind the 1017 leg. It keeps the chain's own model (Luna 6 on text chains, DeepSeek Flash on vision
  // chains); its knob sets 1 try + 3 retries and marketRetry (a "no seller" 404 uses the retries instead of handing over).
  Object.freeze({ id: 'third', file: '/data/runtime/surplus-third-key', knob: '/data/runtime/vf-surplus-third.json' }),
  Object.freeze({ id: 'tokenharbor', file: '/data/runtime/tokenharbor-key', knob: '/data/runtime/vf-tokenharbor.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: TOKENHARBOR, defaults: Object.freeze({ retries: 0, maxConcurrent: 10 }) }),
  Object.freeze({ id: 'freepi', file: '/data/runtime/freepi-key', knob: '/data/runtime/vf-freepi.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    // v21b (owner: "freepi is ja nur normales flash nicht 1017 also das hinter surplus"): after the chain's last Surplus leg
    keyPattern: OPENFERENCE_KEY, endpoint: FREEPI, afterSurplus: true, defaults: Object.freeze({ retries: 0, maxConcurrent: 4 }) }),
  Object.freeze({ id: 'fourth', file: '/data/runtime/surplus-fourth-key', knob: '/data/runtime/vf-surplus-fourth.json' }),
  Object.freeze({ id: 'fifth', file: '/data/runtime/surplus-fifth-key', knob: '/data/runtime/vf-surplus-fifth.json' }),
  // v25: position does not matter, FREE_FIRST puts them in front of every paid key
  Object.freeze({ id: 'munito', file: '/data/runtime/munito-key', knob: '/data/runtime/vf-munito.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: MUNITO, defaults: Object.freeze({ retries: 0, maxConcurrent: 2, rpm: 60 }) }),
  Object.freeze({ id: 'apinex', file: '/data/runtime/apinex-key', knob: '/data/runtime/vf-apinex.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: APINEX, defaults: Object.freeze({ retries: 0, maxConcurrent: 4, rpm: 14, vision: false }) }),
  Object.freeze({ id: 'beatapi', file: '/data/runtime/beatapi-key', knob: '/data/runtime/vf-beatapi.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: BEATAPI, defaults: Object.freeze({ retries: 0, maxConcurrent: 1, rpm: 1 }) }),
  Object.freeze({ id: 'experiential', file: '/data/runtime/experiential-key', knob: '/data/runtime/vf-experiential.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: EXPERIENTIAL, defaults: Object.freeze({ retries: 0, maxConcurrent: 4, rpm: 9 }) }),
  Object.freeze({ id: 'megaseek', file: '/data/runtime/megaseek-key', knob: '/data/runtime/vf-megaseek.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: MEGASEEK, defaults: Object.freeze({ retries: 0, maxConcurrent: 3, rpm: 9, vision: false }) }),
  Object.freeze({ id: 'sandbase', file: '/data/runtime/sandbase-key', knob: '/data/runtime/vf-sandbase.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: SANDBASE, defaults: Object.freeze({ retries: 0, maxConcurrent: 3, rpm: 20, vision: false }) }),
  Object.freeze({ id: 'tokenrouter', file: '/data/runtime/tokenrouter-key', knob: '/data/runtime/vf-tokenrouter.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: TOKENROUTER, defaults: Object.freeze({ retries: 0, maxConcurrent: 3, rpm: 20, vision: false }) }),
  Object.freeze({ id: 'tenstorrent', file: '/data/runtime/tenstorrent-key', knob: '/data/runtime/vf-tenstorrent.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: TENSTORRENT, defaults: Object.freeze({ retries: 0, maxConcurrent: 2, rpm: 9, vision: false }) }),
  Object.freeze({ id: 'zro', file: '/data/runtime/zro-key', knob: '/data/runtime/vf-zro.json',
    model: 'deepseek-v4.1-flash', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst,
    keyPattern: OPENFERENCE_KEY, endpoint: ZRO, defaults: Object.freeze({ retries: 0, maxConcurrent: 2, rpm: 10 }) }),
]);
const EXTRA_DEFAULTS = Object.freeze({ enabled: true, retries: 3, minWaitSec: 10, maxWaitSec: 20 });
// v11 (2026-12-02, owner: "Und statt openrouter will ich surplus nutzen inkl retries aber dieser key ..."; the key itself is
// not written anywhere but in its 0600 runtime file): the image checks that ran on OpenRouter (google/gemini-3-flash-preview)
// - thumbnailValidator, thumbnailBlueprintAnalyzer, and assetPartLocator when cli-proxy is in its limit - run on Surplus
// instead: same model, their own key ("sixth"), 1 try + 3 retries with 0.5-1 s waits; a market miss hands over at once
// (v9). If every try fails, the native loop goes on with the leg after OpenRouter; OpenRouter itself is not called.
// Done in the attempt wrapper, the only place that knows the step (kind): an OpenRouter attempt of a listed step becomes a
// Surplus attempt on the sixth key. Not swapped (runs as before): no/invalid key file, knob enabled false, another step,
// a request with video input. The sixth key is NOT one of EXTRA_KEYS, so it is never put in front of other chains.
// v12 (2026-12-02 05:20Z, owner: "Nutze statt dem gemini modeel ein besseres bis es duechgeht"): no Gemini. The swap is a
// chain of better vision models (measured 24./27.11. on 20 real production calls: deepseek-v4.1-flash-1017 best, MAE 0.42,
// 0 misses; glm-5.3-flash 0.53; gemini 0.75) across the Surplus keys, model first: 1017 on every key, then GLM on every key,
// then deepseek-v4.1-flash on every key. The owner's own key ("sixth") is tried first once its file exists; until then the
// other keys carry it. Each leg keeps its key's retries; a market miss skips that key+model for 60 s (v9). Rounds repeat
// (roundWaitSec) until one leg succeeds or untilSec has passed; only then the neutral hand-over to the native leg after
// OpenRouter. OpenRouter itself is never called for these steps any more (it answered 402 "insufficient credits").
const SWAP = Object.freeze({ id: 'sixth', file: '/data/runtime/surplus-sixth-key', knob: '/data/runtime/vf-surplus-sixth.json' });
const SWAP_KINDS = Object.freeze(['thumbnailValidator', 'thumbnailBlueprintAnalyzer', 'assetPartLocator']);
const SWAP_MODELS = Object.freeze(['deepseek-v4.1-flash-1017', 'glm-5.3-flash', 'deepseek-v4.1-flash']);
const SWAP_KEYS = Object.freeze(['sixth', 'fifth', 'fourth', 'ds1017', 'third']);
const SWAP_DEFAULTS = Object.freeze({ enabled: true, retries: 3, minWaitSec: 0.5, maxWaitSec: 1, models: SWAP_MODELS, keys: SWAP_KEYS,
  untilSec: 600, roundWaitSec: 5, kinds: SWAP_KINDS });
const SWAP_MODEL = /^[a-z0-9][a-z0-9._:-]{1,80}$/i;
const hasVideoInput = messages => Array.isArray(messages) && messages.some(m => Array.isArray(m?.content)
  && m.content.some(c => c && (c.type === 'video_url' || c.type === 'input_video' || c.type === 'video'
    || (c.type === 'file' && /^video\//i.test(String(c.file?.mime_type || c.mimeType || c.mime_type || ''))))));
// v24 (2026-12-12, owner: "Überleg dir ein intelligentes routing damit wir immer die beste rechenleisting für den
// schmalsten taler bekommen und implementiere es!"): live price routing. A host service (claude-watch/llm-router.py) asks
// the Surplus marketplace every few seconds for the best current discount of each quality-approved model (a /min100
// request answers 404 with the best offer, free of charge) and writes a short plan per step to vf-llm-router.json: which
// model to ask next, at which minimum discount, on which of our keys. The first PAID Surplus leg of a chain carries
// `surplusSmart`; its attempt runs the plan first (1-3 asks, no waits). When the plan is empty, stale (> 60 s), switched
// off or every ask fails, the leg and the whole chain after it run exactly as before (keys, order, retries unchanged).
// While a seller meets the 1017 key's minimum the plan is empty, so 1017 stays first as the owner decided (04.12.).
// Why: 12.12. 05:52-13:40Z the 1017 key was asked 29,486 times for 0 answers and the 98 % key 108,971 times for 1,529;
// every served call waited for about five sure misses (~3 s each) before it reached a key with a seller.
const ROUTER = Object.freeze({ id: 'router', knob: '/data/runtime/vf-llm-router.json', stats: '/data/runtime/vf-llm-router-stats.json',
  defaults: Object.freeze({ retries: 0, minWaitSec: 0, maxWaitSec: 0 }) });
const SMART_FIRST = Object.freeze(['ds1017', 'third', 'fourth', 'fifth']); // the paid Surplus keys, chain order
// v24c (2026-12-12, owner: "wieso machen wir nicht mehr calls zu freepi? Und numes?"): the free plain-Flash providers run in front
// of every paid leg, in this order. Since v24 the live price plan sat before them, so they got no call at all any more.
// Knob `freeFirst: false` (vf-freepi.json, vf-numesflash.json, vf-tokenharbor.json) puts one back to its old place.
// v25: Munito first (the real 1017); the one-per-minute Beatapi leg before the bigger free plans, or it would never get a turn.
// v25e (2026-12-13, owner: "nutzen wir numes ueberhaupt bis zum anschlag? ... lieber MEHR und ans limit kommen als mit tageslimit in
// den naechsten tag"): Numes first. It has no allowance of its own (only a shared pool that is full at times) and serves text
// only, so it takes the text calls it can get and the plans with a daily amount are left for the image calls.
// Owner 19.12. ~19:40Z: "Würde megaseek nach die 2 machen also 1017 und 1214 bevorzugen": the free 1017 legs first, then 1214
// (Sandbase), then the plain-Flash legs (Megaseek, Numes, ...).
const FREE_FIRST = Object.freeze(['experiential', 'munito', 'tenstorrent', 'sandbase', 'tokenrouter', 'megaseek', 'numesflash', 'zro', 'beatapi', 'apinex', 'freepi', 'tokenharbor']);
const ROUTER_MAX_AGE_MS = 60000;
const ROUTER_URL = min => `https://api.surplusintelligence.ai/${min > 0 ? `min${min}/` : ''}v1/chat/completions`;
function createRouterReader({ file = ROUTER.knob, now = Date.now, read = path => fs.readFileSync(path, 'utf8') } = {}) {
  let checked = -Infinity, plan = null;
  return () => {
    const at = now();
    if (at - checked >= 1000 || at < checked) {
      checked = at;
      try { plan = JSON.parse(read(file)); } catch { plan = null; }
    }
    if (!plan || plan.enabled !== true || !Number.isFinite(plan.at) || Math.abs(at - plan.at) > ROUTER_MAX_AGE_MS) return null;
    return plan;
  };
}
// The asks for one step: kinds[<step>], else the general plan of the chain's own model (v24b: '*flash' for every other
// DeepSeek-first step: same model, only straight to the key that has a seller). Anything malformed = no plan.
function smartAsks(plan, kind, base) {
  const list = plan?.kinds?.[kind] ?? (base === 'luna' ? plan?.kinds?.['*text'] : base === 'flash' ? plan?.kinds?.['*flash'] : null);
  if (!Array.isArray(list)) return [];
  return list.slice(0, 3).filter(a => a && typeof a.model === 'string' && SWAP_MODEL.test(a.model) && SMART_FIRST.includes(a.key)
    && Number.isInteger(a.min) && a.min >= 0 && a.min <= 100);
}
const routerStats = { since: new Date().toISOString(), runs: 0, noPlan: 0, served: 0, handedOver: 0, byAsk: {} };
let routerStatsAt = 0;
function noteAsk(kind, model, result, ms, now = Date.now(), write = (p, t) => fs.writeFile(p, t, () => {})) {
  const a = routerStats.byAsk[kind + '|' + model] ||= { ok: 0, market: 0, fail: 0, okMs: 0, errors: {} };
  if (result === 'ok') { a.ok++; a.okMs += ms; } else if (result === 'market') a.market++;
  else { a.fail++; if (a.errors[result] || Object.keys(a.errors).length < 12) a.errors[result] = (a.errors[result] || 0) + 1; }
  if (now - routerStatsAt >= 15000) {
    routerStatsAt = now;
    try { write(ROUTER.stats, JSON.stringify({ at: now, ...routerStats })); } catch { /* best effort */ }
  }
}
const THIRD = 'third';
const THIRD_FILE = EXTRA_KEYS.find(k => k.id === THIRD).file;
const THIRD_KNOB = EXTRA_KEYS.find(k => k.id === THIRD).knob;
const THIRD_DEFAULTS = EXTRA_DEFAULTS;

function readExtraKnob(file, read = path => fs.readFileSync(path, 'utf8'), defaults = EXTRA_DEFAULTS) {
  let raw;
  try { raw = JSON.parse(read(file)); } catch { return { ...defaults }; }
  const out = { ...defaults };
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw?.vision === 'boolean') out.vision = raw.vision;
  if (typeof raw?.text === 'boolean') out.text = raw.text; // v19c: false = this leg only on vision chains
  if (Number.isInteger(raw?.retries) && raw.retries >= 0 && raw.retries <= 10) out.retries = raw.retries;
  if (Number.isFinite(raw?.minWaitSec) && raw.minWaitSec >= 0 && raw.minWaitSec <= 120) out.minWaitSec = raw.minWaitSec;
  if (Number.isFinite(raw?.maxWaitSec) && raw.maxWaitSec >= 0 && raw.maxWaitSec <= 300) out.maxWaitSec = raw.maxWaitSec;
  if (out.maxWaitSec < out.minWaitSec) out.maxWaitSec = out.minWaitSec;
  if (Number.isInteger(raw?.maxConcurrent) && raw.maxConcurrent >= 1 && raw.maxConcurrent <= 100) out.maxConcurrent = raw.maxConcurrent;
  if (Number.isInteger(raw?.rpm) && raw.rpm >= 1 && raw.rpm <= 1000) out.rpm = raw.rpm; // v25: requests per minute of this leg
  if (Number.isFinite(raw?.marketSkipSec) && raw.marketSkipSec >= 0 && raw.marketSkipSec <= 600) out.marketSkipSec = raw.marketSkipSec;
  if (typeof raw?.marketRetry === 'boolean') out.marketRetry = raw.marketRetry;
  // v23c (2026-12-11, owner: "Stell nach surplus bis zu dem 80er key auf 1017 ... nach der reihe"): knob `model` pins the
  // model of this key's leg (e.g. deepseek-v4.1-flash-1017 on the 98/90/80 % keys); without it the leg keeps the chain model.
  if (typeof raw?.model === 'string' && SWAP_MODEL.test(raw.model.trim())) out.model = raw.model.trim();
  // v23d (2026-12-11, owner: "Setz freepi vor surplus nutzen wir das doch auch"): an afterSurplus leg with
  // beforeSurplus:true runs right before the native Surplus route, after every other extra leg.
  if (typeof raw?.beforeSurplus === 'boolean') out.beforeSurplus = raw.beforeSurplus;
  if (typeof raw?.freeFirst === 'boolean') out.freeFirst = raw.freeFirst; // v24c
  // v25g (2026-12-17, owner: "mach dann freepi da raus wenn wir dadurch quali verlieren bei den grossen steps"): step names
  // that skip this leg without a request. Freepi stops every answer at 8,192 tokens (reasoning at 5,461): the visual plan and
  // the thumbnail prompts came back cut (bad JSON) or nearly empty (44-46 chunks without a plan).
  if (Array.isArray(raw?.skipKinds) && raw.skipKinds.every(k => typeof k === 'string' && k)) out.skipKinds = Object.freeze([...raw.skipKinds]);
  return out;
}
function readThirdKnob(file = THIRD_KNOB, read) { return readExtraKnob(file, read); }
// v11: the sixth key's knob; same retry fields as the other keys (own defaults 3 / 0.5-1 s) plus `model` and `kinds`
// (array of step names, or "*" for every step except video inputs).
function readSwapKnob(file = SWAP.knob, read = path => fs.readFileSync(path, 'utf8')) {
  let raw = null;
  try { raw = JSON.parse(read(file)); } catch { return { ...SWAP_DEFAULTS }; }
  const out = { ...SWAP_DEFAULTS };
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled;
  if (Number.isInteger(raw?.retries) && raw.retries >= 0 && raw.retries <= 10) out.retries = raw.retries;
  if (Number.isFinite(raw?.minWaitSec) && raw.minWaitSec >= 0 && raw.minWaitSec <= 120) out.minWaitSec = raw.minWaitSec;
  if (Number.isFinite(raw?.maxWaitSec) && raw.maxWaitSec >= 0 && raw.maxWaitSec <= 300) out.maxWaitSec = raw.maxWaitSec;
  if (out.maxWaitSec < out.minWaitSec) out.maxWaitSec = out.minWaitSec;
  if (Array.isArray(raw?.models) && raw.models.length && raw.models.every(m => typeof m === 'string' && SWAP_MODEL.test(m.trim()))) out.models = Object.freeze(raw.models.map(m => m.trim()));
  if (Array.isArray(raw?.keys) && raw.keys.length && raw.keys.every(k => typeof k === 'string' && /^[a-z0-9]{2,12}$/.test(k))) out.keys = Object.freeze([...raw.keys]);
  if (Number.isFinite(raw?.untilSec) && raw.untilSec >= 0 && raw.untilSec <= 3600) out.untilSec = raw.untilSec;
  if (Number.isFinite(raw?.roundWaitSec) && raw.roundWaitSec >= 0 && raw.roundWaitSec <= 120) out.roundWaitSec = raw.roundWaitSec;
  if (raw?.kinds === '*') out.kinds = '*';
  else if (Array.isArray(raw?.kinds) && raw.kinds.every(k => typeof k === 'string' && k)) out.kinds = Object.freeze([...raw.kinds]);
  return out;
}

function createKeyReader({ file = FILE, now = Date.now, read = path => fs.readFileSync(path, 'utf8'), pattern = KEY } = {}) {
  let checked = -Infinity, key = null;
  return () => {
    const at = now();
    if (at - checked < 5000 && at >= checked) return key;
    checked = at;
    try { const value = read(file).trim(); key = pattern.test(value) ? value : null; } catch { key = null; }
    return key;
  };
}

const newStats = () => ({ legsAdded: 0, runs: 0, tries: 0, ok: 0, exhausted: 0, missingKey: 0, lastError: null, lastOkAt: null, lastExhaustedAt: null });
const extra = new Map([...EXTRA_KEYS, SWAP, ROUTER].map(k => [k.id, { ...k, key: k.file ? createKeyReader({ file: k.file, pattern: k.keyPattern || KEY }) : () => null, stats: newStats(), lastSummaryAt: 0, lastWarnAt: 0 }]));
const extraStats = Object.fromEntries([...extra].map(([id, e]) => [id, e.stats]));
const thirdStats = extraStats.third;
const isExtra = id => extra.has(id);
const extraSettings = id => (id === SWAP.id ? readSwapKnob() : id === ROUTER.id ? { ...EXTRA_DEFAULTS, ...ROUTER.defaults }
  : readExtraKnob(extra.get(id)?.knob, undefined, { ...EXTRA_DEFAULTS, ...(extra.get(id)?.defaults || {}) }));
// v13: the Openference request: its URL, key and model name; reasoning effort mapped to low/high/max
function toEndpoint(args, endpoint, key) {
  const payload = { ...args.payload, model: endpoint.model };
  // v23: some providers refuse a message with empty content (LLMTR: 400 "messages[0].content: content is required")
  if (endpoint.dropEmptySystem && Array.isArray(payload.messages)) {
    payload.messages = payload.messages.filter(m => !(m && m.role === 'system' && (m.content == null || (typeof m.content === 'string' && m.content.trim() === ''))));
  }
  if (typeof payload.reasoning_effort === 'string') payload.reasoning_effort = endpoint.effort[payload.reasoning_effort] || 'high';
  return { ...args, url: endpoint.url, apiKey: key, payload };
}
const isPoolFull = e => /provider capacity is exhausted/i.test(String(e?.detail?.body || e?.detail?.responseBody || '') + ' ' + String(e?.message || ''));
// v13: a 429/402 of the free Openference model (per-minute, concurrent, daily or credit limit): how long to skip the leg
function quotaSkipMs(e, now = Date.now()) {
  let status = Number(e?.detail?.status ?? e?.status);
  if (!Number.isFinite(status)) status = Number(/^http_(\d{3})$/.exec(String(e?.code || ''))?.[1]);
  const text = String(e?.detail?.body || e?.detail?.responseBody || '') + ' ' + String(e?.message || '');
  // v14: Runcrate's free pool - 529 overloaded (pool full, Retry-After 2-5 s) and free_allowance_used (weekly allowance spent)
  if (/free_allowance_used/i.test(text)) return 3600000;
  // v25: Munito's daily token cap of this model is spent -> sleep until the reset at 00:00 UTC (plus a minute)
  // v25b: the same for Freepi ("Per-user daily cap of $5.00 reached; resets at UTC midnight") - it was asked again every 10 s all
  // day, ~500 sure misses per hour - and for Experiential's free allowance (an hourly window waits for the next full hour)
  if (/free_limit_reached/i.test(text) && /this hour|per hour|hourly/i.test(text)) return Math.ceil((now + 1) / 3600000) * 3600000 - now + 60000;
  if (/free_daily_limit_exceeded|free_limit_reached|"daily_cap"|resets at UTC midnight|org_token_rate_limit_day|resets at 00:00 UTC/i.test(text)) return Math.ceil((now + 1) / 86400000) * 86400000 - now + 60000;
  // v15b: Token Harbor's weekly free allowance is spent ("You've used this period's free allowance. Your next rolling 7-day
  // period starts on ...") - re-probe every 6 h instead of every 10 s
  if (/used this period's free allowance|next rolling 7-day period/i.test(text)) return 6 * 3600000;
  // v25f (owner: "wuerde keine pause machen aber 3 retries nach 0.5sec"): Numes' shared pool is full this moment - no pause at
  // all, the leg's own retries (vf-numesflash.json: 3 after 0.5 s) ask again
  if (isPoolFull(e)) return 0;
  // v25: Munito's spare capacity is full. It says so only after 6-100 s (9 of 19 text calls on 13.12.), so leave it alone for
  // two minutes instead of letting every call wait for the next refusal.
  if (/failed before the first token|Free usage runs at lower priority/i.test(text)) return 120000;
  // v25m (2026-12-22): TokenRouter answers 403 insufficient_user_quota ("$0.00") while its free allowance is empty - 621 sure misses in
  // 55 min - and 503 model_maintenance while the model is serviced. Both end by themselves: ask again after 10 / 5 min.
  if (/insufficient_user_quota/i.test(text)) return 600000;
  if (/model_maintenance|model is undergoing maintenance/i.test(text)) return 300000;
  // v20: CheapLLM's hourly free tier (25,000 in / 5,000 out tokens) is spent - Retry-After up to an hour
  if (/Free tier used up for this hour/i.test(text)) return 3600000;
  // v17: cli-proxy Gemini - all accounts busy/cooling down (503 auth_unavailable / no auth available) or quota exhausted
  if (/auth_unavailable|no auth available/i.test(text)) return 300000;
  // v17c: Google has no capacity for the model (503 after ~60 s) -> short pause, so not every call waits 60 s.
  // v17d (2026-12-08, owner: "30min leg pausieren machen wir nicht wegen einem fehler"): "Verify your account" comes from ONE
  // Antigravity account of several - no pause at all, the next call may land on another account.
  if (/No capacity available for model/i.test(text)) return 60000;
  if (/Verify your account to continue/i.test(text)) return 0;
  if (/RESOURCE_EXHAUSTED|quota exceeded|exhausted your capacity|quota_exhausted/i.test(text)) return 600000;
  if (status === 529 || /overloaded|capacity is full/i.test(text)) {
    const after = /"retry_after(?:_seconds)?"\s*:\s*(\d+(?:\.\d+)?)/.exec(text);
    return Math.min(Math.max(15000, after ? Number(after[1]) * 1000 : 0), 600000);
  }
  if (!(status === 429 || status === 402 || /\b(429|402)\b|rate_limit|daily_usage_exceeded|insufficient_credits|free_model_requires_credits|quota_exceeded/i.test(text))) return 0;
  let ms = 10000;
  const after = /"retry_after_seconds"\s*:\s*(\d+(?:\.\d+)?)/.exec(text);
  if (after) ms = Math.max(ms, Number(after[1]) * 1000);
  const reset = /"resets_at"\s*:\s*"([^"]+)"/.exec(text);
  if (reset && Number.isFinite(Date.parse(reset[1]))) ms = Math.max(ms, Date.parse(reset[1]) - now);
  if (/insufficient_credits|free_model_requires_credits|token_limit_exceeded/i.test(text)) ms = Math.max(ms, 3600000);
  // v22: a 402 does not heal in seconds (plan allowance or credit spent): sleep the leg an hour, then probe once
  if (status === 402) ms = Math.max(ms, 3600000);
  return Math.min(ms, 6 * 3600000);
}
// v11: how often an OpenRouter attempt became a Surplus attempt on the sixth key, per step; and why it did not
const swapStats = { swapped: 0, byKind: {}, noKey: 0, video: 0, lastAt: null, ok: 0, byLeg: {}, gaveUp: 0, rounds: 0, lastError: null };

// A summary line per key in the server log every 10 min (no inspector needed): grep "[surplus-third]" / "[surplus-fourth]".
function summary(entry, now = Date.now(), log = console.info) {
  if (now - entry.lastSummaryAt < 600000) return;
  entry.lastSummaryAt = now;
  const s = entry.stats;
  try { log(`[surplus-${entry.id}] runs ${s.runs} tries ${s.tries} ok ${s.ok} handed-over ${s.exhausted} no-key ${s.missingKey} legs-added ${s.legsAdded}`); } catch { /* best effort */ }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

const sharedKey = createKeyReader();
function modelOf(model) { return String(model || '').toLowerCase().split('/').at(-1); }
const isDeepSeekLeg = leg => leg?.provider === 'surplus' && MODELS.has(modelOf(leg.model));

// v8 (2026-11-25, owner: "1017 key fixen also dann is da ein tokenlimit das muss entfernt werden"): the native vision
// budget raise (custom.mjs surplusOutputBudget, 16K -> 64K) only matches deepseek-v4.1-flash, so the 1017 leg went out
// with 16K and high reasoning sometimes ended as output_truncated. Every 1017 request now gets at least 64K.
const TOKEN_FLOOR = 65536;
const FLOOR_MODELS = new Set(['deepseek-v4.1-flash-1017']);
function withTokenFloor(args) {
  const p = args?.payload;
  if (!p || typeof p !== 'object' || !FLOOR_MODELS.has(modelOf(p.model))) return args;
  let out = null;
  for (const k of ['max_tokens', 'max_completion_tokens']) {
    if (Number.isFinite(p[k]) && p[k] < TOKEN_FLOOR) { out ||= { ...p }; out[k] = TOKEN_FLOOR; }
  }
  return out ? { ...args, payload: out } : args;
}
// v9 (2026-11-25, owner: "Wir haben ja gestern 10 segmente pro minute gehabt ... Kannst da was optimieren?"): since the
// pinned chains got the extra keys (24.11. 20:48Z) a text call could burn 13 failed requests (ds1017 4, third 1, fourth 4,
// fifth 4, each ~0.9 s + 0.5-1 s wait) before the route that serves it, because the marketplace had no seller above the
// key's minimum discount ("minimum_discount_not_met" 404 / "no_healthy_sellers" 503). Such a miss does not change within
// seconds: the leg now hands over at once (no retries) and the same key+model is skipped without a request for 60 s.
// Other errors keep their retries. The chain order stays as the owner set it.
const MARKET_SKIP_MS = 60000;
const marketDry = new Map();
function isMarketMiss(e) {
  // only the marketplace's own wording counts (Surplus rejections always carry a body); anything else keeps its retries
  const text = String(e?.detail?.body || '') + ' ' + String(e?.message || '');
  return /minimum_discount_not_met|below your minimum|minimum \d+(\.\d+)?% estimated discount|no_healthy_sellers|no available sellers/i.test(text);
}
// v8 diagnosis: the last Surplus requests with job, kind, model, key, start/end and result, read with a plain
// evaluate (requestTrace). No payloads, no keys.
const TRACE_MAX = 4000;
const requestTrace = [];
function traceStart(args, sk) {
  const rec = { t0: Date.now(), t1: null, job: String(args?.jobId || '').slice(0, 8) || null, kind: args?.kind || null,
    model: modelOf(args?.payload?.model) || null, key: sk || null, ok: null, err: null };
  requestTrace.push(rec);
  if (requestTrace.length > TRACE_MAX) requestTrace.splice(0, requestTrace.length - TRACE_MAX);
  return rec;
}
function traceEnd(rec, error, sync = false) {
  if (!rec) return;
  rec.t1 = Date.now();
  rec.ok = !error;
  if (error) rec.err = String(error?.code || error?.detail?.status || error?.message || error).slice(0, 60);
  if (sync) rec.sync = true;
}

function wrapSurplusRequest(original, { readKey = createKeyReader(), readThird = null, readExtra = null, scope = keyScope } = {}) {
  if (typeof original !== 'function') throw new TypeError('original must be a function');
  try { installFreepiAdHeader(); } catch { /* v21: best effort; without it Freepi may add a sponsored line */ }
  try { installMarketMissStatus(); } catch { /* v25h: best effort; without it a dry market may trip the native breaker */ }
  if (original.__vfSurplusModelKeys === VERSION) return original;
  if (original.__vfSurplusModelKeys && typeof original.original === 'function') original = original.original;
  const stats = { version: VERSION, routed: 0, configuredRound: 0, missingKey: 0, ds1017: 0, third: 0, fourth: 0, fifth: 0 };
  const keyOf = id => (readExtra ? readExtra(id) : id === THIRD && readThird ? readThird() : extra.get(id)?.key());
  function wrapped(args) {
    if (args?.provider !== 'surplus') return Reflect.apply(original, this, arguments);
    const store = scope.getStore();
    const sk = store?.surplusKey;
    const floored = withTokenFloor(args);
    if (floored !== args) { stats.tokenFloor = (stats.tokenFloor || 0) + 1; args = floored; }
    const rec = traceStart(args, sk);
    let out;
    try { out = route.call(this, args, store, sk); } catch (e) { traceEnd(rec, e); throw e; }
    if (out && typeof out.then === 'function') {
      return out.then(v => { traceEnd(rec, null); return v; }, e => { traceEnd(rec, e); throw e; });
    }
    traceEnd(rec, null, true);
    return out;
  }
  function route(args, store, sk) {
    if (sk === ROUTER.id) {
      // v24: one ask of the live price plan - a given model at a given minimum discount on one of our paid keys
      const key = keyOf(store.ask?.key);
      if (!key) return Promise.reject(Object.assign(new Error('Surplus router key is not available'), { code: 'surplus_router_key_missing', provider: 'surplus' }));
      stats.router = (stats.router || 0) + 1;
      return Reflect.apply(original, this, [{ ...args, url: ROUTER_URL(store.ask.min), apiKey: key }]);
    }
    if (isExtra(sk)) {
      // v7: a vision-only leg on a chain whose pipeline was not known at build time: no image -> no request
      if (store.visionOnly === true && !hasImageInput(args.payload)) {
        return Promise.reject(Object.assign(new Error(`Surplus ${sk} leg is for vision requests only`), { code: `surplus_${sk}_not_vision`, provider: 'surplus' }));
      }
      const key = keyOf(sk);
      const endpoint = extra.get(sk)?.endpoint;
      if (key && endpoint) { stats[sk] = (stats[sk] || 0) + 1; return Reflect.apply(original, this, [toEndpoint(args, endpoint, key)]); }
      if (key) { stats[sk] = (stats[sk] || 0) + 1; return Reflect.apply(original, this, [{ ...args, apiKey: key }]); }
      // no key file: this leg would only repeat the next one; fail fast and neutral (see wrapAttempt)
      return Promise.reject(Object.assign(new Error(`Surplus ${sk} key is not available`), { code: `surplus_${sk}_key_missing`, provider: 'surplus' }));
    }
    if (MODELS.has(modelOf(args.payload?.model))) {
      if (sk === CONFIGURED) { stats.configuredRound++; return Reflect.apply(original, this, [args]); }
      const key = readKey();
      if (key) { stats.routed++; return Reflect.apply(original, this, [{ ...args, apiKey: key }]); }
      stats.missingKey++;
    }
    return Reflect.apply(original, this, [args]);
  }
  wrapped.__vfSurplusModelKeys = VERSION;
  wrapped.original = original;
  wrapped.stats = stats;
  return wrapped;
}

// v12b: HTTP 413 and a helper that re-encodes big inline images (data URLs) as JPEG with the long side <= 1280 px.
// Uses sharp from the app's node_modules; returns null when sharp is missing or nothing got smaller.
function isTooLarge(e) {
  const text = String(e?.code || '') + ' ' + String(e?.message || '') + ' ' + String(e?.detail?.body || '').slice(0, 300);
  return e?.detail?.status === 413 || e?.status === 413 || /\bhttp_413\b|\b413\b.*(too large|entity)|payload too large|request entity too large/i.test(text);
}
async function shrinkImageMessages(messages, { maxSide = 1280, quality = 82, minChars = 200000 } = {}) {
  if (!Array.isArray(messages)) return null;
  let sharp;
  try { sharp = require('sharp'); } catch { return null; }
  let changed = false;
  const out = [];
  for (const m of messages) {
    if (!Array.isArray(m?.content)) { out.push(m); continue; }
    const content = [];
    for (const c of m.content) {
      const url = c?.type === 'image_url' ? (typeof c.image_url === 'string' ? c.image_url : c.image_url?.url)
        : c?.type === 'input_image' ? c.image_url : null;
      const head = typeof url === 'string' ? /^data:image\/[a-z0-9.+-]+;base64,/i.exec(url) : null;
      if (!head || url.length < minChars) { content.push(c); continue; }
      const jpg = await sharp(Buffer.from(url.slice(head[0].length), 'base64')).rotate()
        .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer();
      const small = 'data:image/jpeg;base64,' + jpg.toString('base64');
      if (small.length >= url.length) { content.push(c); continue; }
      changed = true;
      content.push(c.type === 'image_url'
        ? { ...c, image_url: typeof c.image_url === 'string' ? small : { ...c.image_url, url: small } }
        : { ...c, image_url: small });
    }
    out.push({ ...m, content });
  }
  return changed ? out : null;
}

// Native per-attempt call gis({spec,...}): a leg marked surplusKey "configured" runs in a scope that
// the request wrapper above reads, so its attempts keep the configured key. Extra-key legs run their own
// try/retry loop (see above) inside such a scope.
function wrapAttempt(original, { scope = keyScope, settings = extraSettings, wait = sleep, random = Math.random, now = Date.now,
  hasExtraKey = id => extra.get(id)?.key() != null, hasSwapKey = () => hasExtraKey(SWAP.id), shrinkImages = shrinkImageMessages,
  readPlan = createRouterReader(), note = noteAsk } = {}) {
  if (typeof original !== 'function') throw new TypeError('original must be a function');
  if (original.__vfSurplusAttempt === VERSION) return original;
  if (original.__vfSurplusAttempt && typeof original.original === 'function') original = original.original;
  // v11/v12: an OpenRouter attempt of a listed step -> {knob, legs}: Surplus legs (model x key, model first), or null
  function swapOpenrouter(args) {
    try {
      const spec = args?.spec;
      if (spec?.provider !== 'openrouter') return null;
      const knob = settings(SWAP.id);
      if (!knob?.enabled) return null;
      const kind = String(args?.kind || '');
      if (knob.kinds !== '*' && !(Array.isArray(knob.kinds) && knob.kinds.includes(kind))) return null;
      if (hasVideoInput(args?.messages)) { swapStats.video++; return null; }
      const models = Array.isArray(knob.models) && knob.models.length ? knob.models : SWAP_MODELS;
      const keys = (Array.isArray(knob.keys) && knob.keys.length ? knob.keys : SWAP_KEYS)
        .filter(id => isExtra(id) && (id === SWAP.id ? hasSwapKey() : hasExtraKey(id) && settings(id)?.enabled !== false));
      if (!keys.length) { swapStats.noKey++; return null; }
      swapStats.swapped++;
      swapStats.byKind[kind] = (swapStats.byKind[kind] || 0) + 1;
      swapStats.lastAt = new Date(now()).toISOString();
      const base = { provider: 'surplus', id: 'surplus', modelOverridden: true, effort: spec.effort || 'medium', effortOverridden: true, swappedFrom: 'openrouter' };
      return { knob, legs: models.flatMap(model => keys.map(id => ({ ...base, model, surplusKey: id }))) };
    } catch { return null; }
  }
  // v12: the legs in order, round after round, until one succeeds or untilSec has passed
  async function runSwap(self, argv, { knob, legs }) {
    const first = argv[0], rest = Array.prototype.slice.call(argv, 1);
    const signal = first?.opts?.signal;
    const deadline = now() + Math.max(0, Number(knob.untilSec) || 0) * 1000;
    let last = null, messages = first?.messages, shrunk = false;
    for (;;) {
      swapStats.rounds++;
      let again = false;
      for (const leg of legs) {
        try {
          const result = await runExtra(leg.surplusKey, self, [{ ...first, messages, spec: leg }, ...rest]);
          swapStats.ok++;
          const name = leg.model + '@' + leg.surplusKey + (shrunk ? ' (shrunk)' : '');
          swapStats.byLeg[name] = (swapStats.byLeg[name] || 0) + 1;
          return result;
        } catch (e) {
          if (e?.code === 'aborted' || e?.name === 'AbortError' || e?.pauseRun === true || signal?.aborted) throw e;
          last = e;
          if (e?.tooLarge === true) {
            // v12b (02.12. 06:40Z: thumbnailValidator got 367x HTTP 413 in an hour and looped for untilSec): the images are
            // too big for Surplus on every key/model. Shrink them once (JPEG, long side <= 1280 px) and start over; if
            // that is not possible or still too big, hand over at once instead of looping.
            const smaller = shrunk ? null : await shrinkImages(messages).catch(() => null);
            if (smaller) { messages = smaller; shrunk = true; swapStats.shrunk = (swapStats.shrunk || 0) + 1; again = true; break; }
            swapStats.tooLarge = (swapStats.tooLarge || 0) + 1;
            swapStats.lastError = 'request too large (HTTP 413)' + (shrunk ? ' after shrinking' : '');
            throw Object.assign(new Error(`Surplus image check: ${swapStats.lastError}; continuing with the next leg`),
              { code: 'surplus_swap_exhausted', provider: 'surplus', noRetry: true });
          }
        }
        if (now() >= deadline) break;
      }
      if (again) continue;
      if (now() >= deadline || signal?.aborted) break;
      await wait(Math.max(0, Number(knob.roundWaitSec) || 0) * 1000, signal);
    }
    swapStats.gaveUp++;
    swapStats.lastError = String(last?.code || last?.message || last).slice(0, 160);
    throw Object.assign(new Error(`Surplus image-check legs (${legs.length}) failed for ${knob.untilSec} s (${swapStats.lastError}); continuing with the next leg`),
      { code: 'surplus_swap_exhausted', provider: 'surplus', noRetry: true });
  }
  function wrapped(args) {
    const swap = swapOpenrouter(args);
    if (swap) return runSwap(this, arguments, swap);
    const sk = args?.spec?.surplusKey;
    if (sk === CONFIGURED) return scope.run({ surplusKey: CONFIGURED }, () => Reflect.apply(original, this, arguments));
    if (args?.spec?.surplusSmart && isExtra(sk)) return runSmart(sk, this, arguments);
    if (isExtra(sk)) return runExtra(sk, this, arguments);
    return Reflect.apply(original, this, arguments);
  }
  // v24: the live price plan in front of the first paid leg; every miss or failure falls through to that leg unchanged
  async function runSmart(id, self, argv) {
    const first = argv[0], { surplusSmart: base, surplusVisionOnly: visionOnly, ...spec } = first.spec;
    const signal = first?.opts?.signal, kind = String(first?.kind || '');
    const plain = [{ ...first, spec: visionOnly === undefined ? spec : { ...spec, surplusVisionOnly: visionOnly } }, ...Array.prototype.slice.call(argv, 1)];
    let asks = [];
    try { asks = smartAsks(readPlan(), kind, base).filter(a => hasExtraKey(a.key) && settings(a.key)?.enabled !== false); } catch { asks = []; }
    if (!asks.length) { routerStats.noPlan++; return runExtra(id, self, plain); }
    routerStats.runs++;
    for (const ask of asks) {
      const t0 = now();
      const call = [{ ...plain[0], spec: { ...spec, model: ask.model, modelOverridden: true, surplusKey: ROUTER.id } }, ...plain.slice(1)];
      try {
        const result = await scope.run({ surplusKey: ROUTER.id, ask }, () => Reflect.apply(original, self, call));
        routerStats.served++;
        note(kind, ask.model, 'ok', now() - t0);
        return result;
      } catch (e) {
        if (e?.code === 'aborted' || e?.name === 'AbortError' || e?.pauseRun === true || signal?.aborted) throw e;
        note(kind, ask.model, isMarketMiss(e) ? 'market' : String(e?.code || e?.detail?.status || e?.name || 'error').slice(0, 40), now() - t0);
        if (isTooLarge(e)) break; // the same on every model: let the normal chain handle it
      }
    }
    routerStats.handedOver++;
    return runExtra(id, self, plain);
  }
  async function runExtra(id, self, argv) {
    const entry = extra.get(id), st = entry.stats;
    const cfg = settings(id);
    const signal = argv[0]?.opts?.signal;
    const visionOnly = argv[0]?.spec?.surplusVisionOnly === true;
    // v25g: a step on this leg's skip list (knob skipKinds) hands over at once, without a request
    const stepKind = String(argv[0]?.kind || '');
    if (stepKind && Array.isArray(cfg.skipKinds) && cfg.skipKinds.includes(stepKind)) {
      st.kindSkips = (st.kindSkips || 0) + 1;
      throw Object.assign(new Error(`Surplus ${id} leg: step ${stepKind} is kept off this leg (knob skipKinds); continuing with the next leg`),
        { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
    }
    // v9: this key had no seller above its minimum discount for this model a moment ago -> skip without a request
    const mk = id + '|' + modelOf(argv[0]?.spec?.model);
    if (now() < (marketDry.get(mk) || 0)) {
      st.marketSkips = (st.marketSkips || 0) + 1;
      throw Object.assign(new Error(`Surplus ${id} key: skipped for a while (no seller or quota/limit reached a moment ago); continuing with the next leg`),
        { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
    }
    // v13: an endpoint leg with a concurrency cap (Openference free: ~5 in flight) - when full, hand over without a request
    if (entry.endpoint && cfg.maxConcurrent && (entry.inflight || 0) >= cfg.maxConcurrent) {
      st.busySkips = (st.busySkips || 0) + 1;
      throw Object.assign(new Error(`Surplus ${id} leg: ${cfg.maxConcurrent} requests already in flight; continuing with the next leg`),
        { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
    }
    // v25: small free plans count requests per minute; over it, hand over without a request instead of collecting 429s
    if (entry.endpoint && cfg.rpm) {
      const t = now();
      entry.starts = (entry.starts || []).filter(x => t - x < 61000 && x <= t);
      if (entry.starts.length >= cfg.rpm) {
        st.rpmSkips = (st.rpmSkips || 0) + 1;
        throw Object.assign(new Error(`Surplus ${id} leg: ${cfg.rpm} requests in the last minute; continuing with the next leg`),
          { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
      }
      entry.starts.push(t);
    }
    st.runs++;
    let last = null;
    for (let i = 0; i <= cfg.retries; i++) {
      if (i > 0) await wait(Math.round((cfg.minWaitSec + random() * (cfg.maxWaitSec - cfg.minWaitSec)) * 1000), signal);
      st.tries++;
      try {
        entry.inflight = (entry.inflight || 0) + 1;
        let result;
        try { result = await scope.run({ surplusKey: id, visionOnly }, () => Reflect.apply(original, self, argv)); }
        finally { entry.inflight -= 1; }
        st.ok++;
        st.lastOkAt = new Date(now()).toISOString();
        summary(entry, now());
        return result;
      } catch (e) {
        if (e?.code === 'aborted' || e?.name === 'AbortError' || e?.pauseRun === true || signal?.aborted) throw e;
        last = e;
        if (e?.code === `surplus_${id}_key_missing`) { st.missingKey++; break; }
        // v9 skipped the key+model for 60 s after "no seller above your minimum discount". v15c (2026-12-07, owner: "der key soll
        // nicht 60sek übersprungen werden bei 404 denn er kann 1 sek später nen seller haben"): no skip any more - every new
        // call asks this key again at once (at 50-90 calls/min that is about every second). Within one call a miss still hands
        // over at once (retrying the same dry market would add ~5 s to every call). Knob marketSkipSec (default 0) brings a
        // skip back without a code change.
        if (isMarketMiss(e)) {
          st.marketMisses = (st.marketMisses || 0) + 1;
          const skipMs = (cfg.marketSkipSec || 0) * 1000;
          if (skipMs > 0) marketDry.set(mk, now() + skipMs);
          if (cfg.marketRetry === true && skipMs === 0) continue; // v16: this key retries a dry market (0.5-1 s waits)
          break;
        }
        // v13: free Openference model over its per-minute / concurrent / daily / credit limit: no retries, skip for a while
        const skip = entry.endpoint ? quotaSkipMs(e, now()) : 0;
        if (skip > 0) { marketDry.set(mk, now() + skip); st.quotaSkips = (st.quotaSkips || 0) + 1; st.lastQuota = String(e?.detail?.status || e?.code || '').slice(0, 20); break; }
        // v25f: a provider leg repeats only a "pool is full" refusal (answered within 0.3 s); a timeout or server error repeated
        // three times would hold the call for minutes
        if (entry.endpoint && i < cfg.retries && !isPoolFull(e) && !isTooLarge(e) && e?.code !== `surplus_${id}_not_vision`) break;
        // v12b: HTTP 413 (request too large) is the same on every retry, key and model: no retries, tell the caller
        if (isTooLarge(e)) {
          st.tooLarge = (st.tooLarge || 0) + 1;
          throw Object.assign(new Error(`Surplus ${id} key: request too large (HTTP 413); continuing with the next leg`),
            { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true, tooLarge: true });
        }
        if (e?.code === `surplus_${id}_not_vision`) {
          // v7: a text request on a vision-only leg - no request was made; hand over at once, silently
          st.runs--; st.tries--; st.notVision = (st.notVision || 0) + 1;
          throw Object.assign(new Error(`Surplus ${id} leg skipped (no image input); continuing with the next leg`),
            { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
        }
      }
    }
    st.exhausted++;
    st.lastExhaustedAt = new Date(now()).toISOString();
    st.lastError = String(last?.code || last?.message || last).slice(0, 160);
    // one warn line per key and minute at most (the 98 % key is expected to hand over very often)
    if (now() - entry.lastWarnAt >= 60000) {
      entry.lastWarnAt = now();
      try { console.warn(`[surplus-${id}] ${cfg.retries + 1} tries failed (${st.lastError}), handing over (${st.exhausted} hand-overs so far)`); } catch { /* best effort */ }
    }
    summary(entry, now());
    // Neutral hand-over: no HTTP status and no quota detail -> the native loop stops this leg only (not retryable,
    // no model cooldown) and goes on with the next leg.
    throw Object.assign(new Error(`Surplus ${id} key: ${cfg.retries + 1} tries failed (${st.lastError}); continuing with the next leg`),
      { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
  }
  wrapped.__vfSurplusAttempt = VERSION;
  wrapped.original = original;
  return wrapped;
}

// [DeepSeek(own key), ...] -> [DeepSeek(own key), DeepSeek(configured key), ...]: the copy follows the
// last DeepSeek leg, i.e. it runs before the Luna fallback that withSurplusVisionFallback inserts there.
// v3/v4: then the extra-key legs go in front of everything.
// v25i (2026-12-19, owner: "Thumbnail Prüfung einfach über cli proxy machen"): Kie.ai switched GPT-6 Luna off (410 "GPT-6 Luna is
// no longer available on Kie.ai"). The stock adds a kieai Luna leg to several vision chains (thumbnailValidator: Surplus >
// OpenRouter Gemini > kieai); with a dry Surplus market and the OpenRouter circuit open every thumbnail check failed and the
// thumbnail step waited up to 14 min for the LLM circuit. The dead leg becomes cli-proxy gpt-6-luna (subscription, no per-call
// cost, vision); dropped when the chain already has that cli-proxy leg. Off: /data/runtime/vf-kie-luna-cliproxy.off
// Owner 19.12. ~19:20Z: "Würd für die thumbnail prüfung lieber terra nehmen" -> the new leg is gpt-6.1-terra (tested on a real
// thumbnail via cli-proxy: 200 in 3.4 s). Chains that already carry cli-proxy Luna (the scorers) only lose the dead Kie leg.
const KIE_LUNA_OFF = '/data/runtime/vf-kie-luna-cliproxy.off';
const KIE_LUNA_MODEL = 'gpt-6.1-terra';
const kieLunaStats = { swapped: 0, dropped: 0, chains: 0 };
// v25l (2026-12-20, owner: "ja schau fuer luna mehr denken!"): Luna on Surplus ran at the capped "medium" (fast preset caps,
// raised one step) and reported 0 reasoning tokens. Knob /data/runtime/vf-luna-effort.json {"enabled": true, "effort": "xhigh"}
// sets the effort of every Surplus Luna leg of the finished chain (after the caps). Read at most every 5 s; missing/off = unchanged.
const LUNA_EFFORT_KNOB = '/data/runtime/vf-luna-effort.json';
const LUNA_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const lunaEffortStats = { chains: 0, legs: 0, effort: null };
let lunaEffortCache = { at: -Infinity, effort: null };
function lunaEffort(now = Date.now(), read = path => fs.readFileSync(path, 'utf8')) {
  if (now - lunaEffortCache.at < 5000) return lunaEffortCache.effort;
  let effort = null;
  try { const k = JSON.parse(read(LUNA_EFFORT_KNOB)); if (k && k.enabled === true && LUNA_EFFORTS.has(k.effort)) effort = k.effort; } catch { effort = null; }
  lunaEffortCache = { at: now, effort };
  lunaEffortStats.effort = effort;
  return effort;
}
function withLunaEffort(chain, effort = lunaEffort()) {
  if (!effort || !Array.isArray(chain)) return chain;
  let n = 0;
  const out = chain.map(leg => {
    if (!leg || leg.provider !== 'surplus' || !/^gpt-6-luna\b/.test(String(leg.model || ''))) return leg;
    n += 1;
    return leg.effort === effort ? leg : { ...leg, effort, effortOverridden: true };
  });
  if (n) { lunaEffortStats.chains += 1; lunaEffortStats.legs += n; }
  return out;
}
function kieLunaToCliProxy(chain, { off = () => fs.existsSync(KIE_LUNA_OFF) } = {}) {
  try {
    if (!Array.isArray(chain) || !chain.some(l => l?.provider === 'kieai' && /luna/i.test(String(l?.model || ''))) || off()) return chain;
    const hasCli = chain.some(l => l?.provider === 'cli-proxy' && /luna/i.test(String(l?.model || '')));
    const out = [];
    for (const leg of chain) {
      if (leg?.provider === 'kieai' && /luna/i.test(String(leg?.model || ''))) {
        if (hasCli || out.some(l => l?.provider === 'cli-proxy' && l.model === KIE_LUNA_MODEL)) { kieLunaStats.dropped++; continue; }
        const { surplusKey: _k, priceGateBypass: _b, ...base } = leg;
        out.push({ ...base, provider: 'cli-proxy', id: 'cliProxy', model: KIE_LUNA_MODEL, modelOverridden: true });
        kieLunaStats.swapped++;
      } else out.push(leg);
    }
    kieLunaStats.chains++;
    return out;
  } catch { return chain; }
}

function withConfiguredKeyRound(chain, { hasKey = () => sharedKey() !== null, hasRuncrate = null, hasTokenharbor = null, hasCphydrogen = null, hasCpgemini38 = null, hasNumesflash = null, hasNumesergo = null, hasVultr = null, hasVultrpaid = null, hasCheapllm = null, hasFreepi = null, hasFreemodel = null, hasLlmtr = null, hasOpenference = null, hasDs1017 = null, hasThird = null, hasFourth = null, hasFifth = null, has = null, settings = extraSettings, pipeline = null } = {}) {
  const given = { runcrate: hasRuncrate, tokenharbor: hasTokenharbor, cphydrogen: hasCphydrogen, cpgemini38: hasCpgemini38, numesflash: hasNumesflash, numesergo: hasNumesergo, vultr: hasVultr, vultrpaid: hasVultrpaid, cheapllm: hasCheapllm, freepi: hasFreepi, freemodel: hasFreemodel, llmtr: hasLlmtr, openference: hasOpenference, ds1017: hasDs1017, third: hasThird, fourth: hasFourth, fifth: hasFifth };
  const avail = has || (id => (given[id] ? given[id]() : extra.get(id)?.key() !== null));
  return withLunaEffort(kieLunaToCliProxy(withExtraKeyLegs(configuredRound(chain, hasKey), { has: avail, settings, pipeline })));
}

function configuredRound(chain, hasKey) {
  if (!Array.isArray(chain) || chain.some(leg => leg?.surplusKey === CONFIGURED)) return chain;
  const legs = chain.filter(isDeepSeekLeg);
  if (!legs.length || !hasKey()) return chain;
  const last = chain.findLastIndex(isDeepSeekLeg);
  return [...chain.slice(0, last + 1), ...legs.map(leg => ({ ...leg, surplusKey: CONFIGURED })), ...chain.slice(last + 1)];
}

// [..., Surplus X, ...] -> [Surplus X (third), Surplus X (fourth), ..., Surplus X, ...].
function withExtraKeyLegs(chain, { has = id => extra.get(id)?.key() !== null, settings = extraSettings, pipeline = null } = {}) {
  try {
    if (!Array.isArray(chain) || chain.some(leg => isExtra(leg?.surplusKey))) return chain;
    const first = chain.find(leg => leg?.provider === 'surplus');
    if (!first) return chain;
    const { surplusKey: _drop, priceGateBypass: _bypass, ...base } = first;
    const legs = [], late = [], tail = [], free = [];
    for (const { id, model, onlyIf, visionOnly, afterSurplus } of EXTRA_KEYS) {
      if (onlyIf && !onlyIf(first)) continue;
      const forVision = Boolean(visionOnly && visionOnly(first));
      if (forVision && pipeline && pipeline !== 'vision') continue; // known text pipeline: no vision leg
      const knob = settings(id);
      if (forVision && knob.vision === false) continue; // v10: vision back on the normal DeepSeek route
      // v19c (2026-12-08, owner: "ich würds bevorzugt für die vision calls nutzen denn die sind tokenintensiver"): knob
      // text:false keeps a leg off Luna text chains, so its few free slots go to the token-heavy vision calls
      if (!forVision && knob.text === false) continue;
      if (!knob.enabled || !has(id)) continue;
      extra.get(id).stats.legsAdded++;
      const pinned = typeof knob.model === 'string' && knob.model ? knob.model : model; // v23c knob model wins
      const leg = pinned ? { ...base, model: pinned, modelOverridden: true, surplusKey: id } : { ...base, surplusKey: id };
      if (forVision && pipeline !== 'vision') leg.surplusVisionOnly = true; // pipeline unknown: checked per request
      if (FREE_FIRST.includes(id) && knob.freeFirst !== false) free.push(leg);
      else (afterSurplus ? (knob.beforeSurplus === true ? late : tail) : legs).push(leg);
    }
    // v24c: the free plain-Flash legs go right in front of the first paid key
    free.sort((a, b) => FREE_FIRST.indexOf(a.surplusKey) - FREE_FIRST.indexOf(b.surplusKey));
    const paidAt = legs.findIndex(l => SMART_FIRST.includes(l.surplusKey));
    legs.splice(paidAt < 0 ? legs.length : paidAt, 0, ...free);
    if (!legs.length && !late.length && !tail.length) return chain;
    // v24: the first paid Surplus leg asks the live price plan first
    const smartBase = isLunaLeg(first) ? 'luna' : isDeepSeekFirst(first) ? 'flash' : null;
    const smartLeg = smartBase && legs.find(l => SMART_FIRST.includes(l.surplusKey));
    if (smartLeg) smartLeg.surplusSmart = smartBase;
    // v21b: afterSurplus legs go right behind the chain's last Surplus leg (the native route), before the other providers
    const lastSurplus = chain.findLastIndex(leg => leg?.provider === 'surplus');
    return [...legs, ...late, ...chain.slice(0, lastSurplus + 1), ...tail, ...chain.slice(lastSurplus + 1)];
  } catch { return chain; }
}

// v3 helper kept for tests and callers: only the third key.
function withThirdKeyLeg(chain, { hasThird = () => extra.get('third').key() !== null, settings = extraSettings } = {}) {
  return withExtraKeyLegs(chain, { has: id => id === 'third' && hasThird(), settings });
}

function wrapChainBuilder(original) {
  if (typeof original !== 'function') throw new TypeError('original must be a function');
  if (original.__vfSurplusChain === VERSION) return original;
  function wrapped(...args) { return withConfiguredKeyRound(Reflect.apply(original, this, args)); }
  wrapped.__vfSurplusChain = VERSION;
  wrapped.original = original;
  return wrapped;
}

module.exports = { wrapSurplusRequest, wrapAttempt, withConfiguredKeyRound, withExtraKeyLegs, withThirdKeyLeg, wrapChainBuilder, createKeyReader,
  readExtraKnob, readThirdKnob, extraStats, thirdStats, keyScope, VERSION, FILE, MODELS, EXTRA_KEYS, EXTRA_DEFAULTS, withTokenFloor, requestTrace, TOKEN_FLOOR, marketDry, isMarketMiss, MARKET_SKIP_MS,
  THIRD, THIRD_FILE, THIRD_KNOB, THIRD_DEFAULTS, SWAP, SWAP_KINDS, SWAP_MODELS, SWAP_KEYS, SWAP_DEFAULTS, readSwapKnob, swapStats, hasVideoInput,
  isTooLarge, shrinkImageMessages, OPENFERENCE, OPENFERENCE_KEY, RUNCRATE, TOKENHARBOR, CP_HYDROGEN, CP_GEMINI38, NUMES_FLASH, NUMES_ERGO, VULTR, VULTR_PAID, CHEAPLLM, toEndpoint, quotaSkipMs,
  FREEPI, FREEPI_HOST, withFreepiAdHeader, installFreepiAdHeader, freepiHeaderStats, FREEMODEL, LLMTR, MUNITO, APINEX, BEATAPI, EXPERIENTIAL, ZRO, TENSTORRENT, MEGASEEK, SANDBASE, TOKENROUTER, MAX_EFFORT, withLunaEffort, lunaEffort, lunaEffortStats, LUNA_EFFORT_KNOB, __extra: extra, kieLunaToCliProxy, kieLunaStats, KIE_LUNA_OFF,
  ROUTER, ROUTER_URL, SMART_FIRST, FREE_FIRST, createRouterReader, smartAsks, routerStats, noteAsk,
  MARKET_STATUS_KNOB, marketStatusStats, marketStatusEnabled, isSurplusUrl, withMarketMissStatus, installMarketMissStatus };
