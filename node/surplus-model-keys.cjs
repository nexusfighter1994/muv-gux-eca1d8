'use strict';
// DeepSeek V4.1 Flash runs on its own Surplus key (user request 2026-11-05). Every DeepSeek attempt,
// including the native same-model retries and the stream->blocking retry, goes through that key.
// v2: after the DeepSeek leg is exhausted, one more DeepSeek leg (all its retries) runs on the
// configured Surplus key, then the existing Luna fallback, also on the configured key.
// The key lives in a private runtime file (0600), never in source or notes. Missing/invalid file =
// configured key everywhere.
const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');

const VERSION = 'surplus-model-keys-v10';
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
const EXTRA_KEYS = Object.freeze([
  Object.freeze({ id: 'ds1017', file: '/data/runtime/surplus-ds1017-key', knob: '/data/runtime/vf-surplus-ds1017.json',
    model: 'deepseek-v4.1-flash-1017', onlyIf: leg => isLunaLeg(leg) || isDeepSeekFirst(leg), visionOnly: isDeepSeekFirst }),
  Object.freeze({ id: 'third', file: '/data/runtime/surplus-third-key', knob: '/data/runtime/vf-surplus-third.json' }),
  Object.freeze({ id: 'fourth', file: '/data/runtime/surplus-fourth-key', knob: '/data/runtime/vf-surplus-fourth.json' }),
  Object.freeze({ id: 'fifth', file: '/data/runtime/surplus-fifth-key', knob: '/data/runtime/vf-surplus-fifth.json' }),
]);
const EXTRA_DEFAULTS = Object.freeze({ enabled: true, retries: 3, minWaitSec: 10, maxWaitSec: 20 });
const THIRD = 'third';
const THIRD_FILE = EXTRA_KEYS.find(k => k.id === THIRD).file;
const THIRD_KNOB = EXTRA_KEYS.find(k => k.id === THIRD).knob;
const THIRD_DEFAULTS = EXTRA_DEFAULTS;

function readExtraKnob(file, read = path => fs.readFileSync(path, 'utf8')) {
  let raw;
  try { raw = JSON.parse(read(file)); } catch { return { ...EXTRA_DEFAULTS }; }
  const out = { ...EXTRA_DEFAULTS };
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw?.vision === 'boolean') out.vision = raw.vision;
  if (Number.isInteger(raw?.retries) && raw.retries >= 0 && raw.retries <= 10) out.retries = raw.retries;
  if (Number.isFinite(raw?.minWaitSec) && raw.minWaitSec >= 0 && raw.minWaitSec <= 120) out.minWaitSec = raw.minWaitSec;
  if (Number.isFinite(raw?.maxWaitSec) && raw.maxWaitSec >= 0 && raw.maxWaitSec <= 300) out.maxWaitSec = raw.maxWaitSec;
  if (out.maxWaitSec < out.minWaitSec) out.maxWaitSec = out.minWaitSec;
  return out;
}
function readThirdKnob(file = THIRD_KNOB, read) { return readExtraKnob(file, read); }

function createKeyReader({ file = FILE, now = Date.now, read = path => fs.readFileSync(path, 'utf8') } = {}) {
  let checked = -Infinity, key = null;
  return () => {
    const at = now();
    if (at - checked < 5000 && at >= checked) return key;
    checked = at;
    try { const value = read(file).trim(); key = KEY.test(value) ? value : null; } catch { key = null; }
    return key;
  };
}

const newStats = () => ({ legsAdded: 0, runs: 0, tries: 0, ok: 0, exhausted: 0, missingKey: 0, lastError: null, lastOkAt: null, lastExhaustedAt: null });
const extra = new Map(EXTRA_KEYS.map(k => [k.id, { ...k, key: createKeyReader({ file: k.file }), stats: newStats(), lastSummaryAt: 0, lastWarnAt: 0 }]));
const extraStats = Object.fromEntries([...extra].map(([id, e]) => [id, e.stats]));
const thirdStats = extraStats.third;
const isExtra = id => extra.has(id);
const extraSettings = id => readExtraKnob(extra.get(id)?.knob);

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
    if (isExtra(sk)) {
      // v7: a vision-only leg on a chain whose pipeline was not known at build time: no image -> no request
      if (store.visionOnly === true && !hasImageInput(args.payload)) {
        return Promise.reject(Object.assign(new Error(`Surplus ${sk} leg is for vision requests only`), { code: `surplus_${sk}_not_vision`, provider: 'surplus' }));
      }
      const key = keyOf(sk);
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

// Native per-attempt call gis({spec,...}): a leg marked surplusKey "configured" runs in a scope that
// the request wrapper above reads, so its attempts keep the configured key. Extra-key legs run their own
// try/retry loop (see above) inside such a scope.
function wrapAttempt(original, { scope = keyScope, settings = extraSettings, wait = sleep, random = Math.random, now = Date.now } = {}) {
  if (typeof original !== 'function') throw new TypeError('original must be a function');
  if (original.__vfSurplusAttempt === VERSION) return original;
  if (original.__vfSurplusAttempt && typeof original.original === 'function') original = original.original;
  function wrapped(args) {
    const sk = args?.spec?.surplusKey;
    if (sk === CONFIGURED) return scope.run({ surplusKey: CONFIGURED }, () => Reflect.apply(original, this, arguments));
    if (isExtra(sk)) return runExtra(sk, this, arguments);
    return Reflect.apply(original, this, arguments);
  }
  async function runExtra(id, self, argv) {
    const entry = extra.get(id), st = entry.stats;
    const cfg = settings(id);
    const signal = argv[0]?.opts?.signal;
    const visionOnly = argv[0]?.spec?.surplusVisionOnly === true;
    // v9: this key had no seller above its minimum discount for this model a moment ago -> skip without a request
    const mk = id + '|' + modelOf(argv[0]?.spec?.model);
    if (now() < (marketDry.get(mk) || 0)) {
      st.marketSkips = (st.marketSkips || 0) + 1;
      throw Object.assign(new Error(`Surplus ${id} key: no seller above its minimum discount in the last ${MARKET_SKIP_MS / 1000} s; continuing with the next leg`),
        { code: `surplus_${id}_key_exhausted`, provider: 'surplus', noRetry: true });
    }
    st.runs++;
    let last = null;
    for (let i = 0; i <= cfg.retries; i++) {
      if (i > 0) await wait(Math.round((cfg.minWaitSec + random() * (cfg.maxWaitSec - cfg.minWaitSec)) * 1000), signal);
      st.tries++;
      try {
        const result = await scope.run({ surplusKey: id, visionOnly }, () => Reflect.apply(original, self, argv));
        st.ok++;
        st.lastOkAt = new Date(now()).toISOString();
        summary(entry, now());
        return result;
      } catch (e) {
        if (e?.code === 'aborted' || e?.name === 'AbortError' || e?.pauseRun === true || signal?.aborted) throw e;
        last = e;
        if (e?.code === `surplus_${id}_key_missing`) { st.missingKey++; break; }
        // v9: "no seller above your minimum discount" does not change within seconds: no retries, remember it for a minute
        if (isMarketMiss(e)) { marketDry.set(mk, now() + MARKET_SKIP_MS); st.marketMisses = (st.marketMisses || 0) + 1; break; }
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
function withConfiguredKeyRound(chain, { hasKey = () => sharedKey() !== null, hasDs1017 = null, hasThird = null, hasFourth = null, hasFifth = null, has = null, settings = extraSettings, pipeline = null } = {}) {
  const given = { ds1017: hasDs1017, third: hasThird, fourth: hasFourth, fifth: hasFifth };
  const avail = has || (id => (given[id] ? given[id]() : extra.get(id)?.key() !== null));
  return withExtraKeyLegs(configuredRound(chain, hasKey), { has: avail, settings, pipeline });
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
    const legs = [];
    for (const { id, model, onlyIf, visionOnly } of EXTRA_KEYS) {
      if (onlyIf && !onlyIf(first)) continue;
      const forVision = Boolean(visionOnly && visionOnly(first));
      if (forVision && pipeline && pipeline !== 'vision') continue; // known text pipeline: no vision leg
      const knob = settings(id);
      if (forVision && knob.vision === false) continue; // v10: vision back on the normal DeepSeek route
      if (!knob.enabled || !has(id)) continue;
      extra.get(id).stats.legsAdded++;
      const leg = model ? { ...base, model, modelOverridden: true, surplusKey: id } : { ...base, surplusKey: id };
      if (forVision && pipeline !== 'vision') leg.surplusVisionOnly = true; // pipeline unknown: checked per request
      legs.push(leg);
    }
    return legs.length ? [...legs, ...chain] : chain;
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
  THIRD, THIRD_FILE, THIRD_KNOB, THIRD_DEFAULTS };
