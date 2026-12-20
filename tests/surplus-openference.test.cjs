'use strict';
// node --test tests/surplus-openference.test.cjs  (v13: Openference free DeepSeek-V4.1-Flash-1017 leg in front of Surplus)
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../node/surplus-model-keys.cjs');

const deep = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash', modelOverridden: true, effort: 'high' };
const luna = { provider: 'surplus', id: 'surplus', model: 'gpt-5.6-luna', effort: 'medium' };
const cli = { provider: 'cli-proxy', id: 'cliProxy', model: 'gpt-6.1-sol' };
const img = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }];
const settings = id => ({ ...M.EXTRA_DEFAULTS, freeFirst: false, ...(id === 'openference' ? { retries: 0, maxConcurrent: 5 } : {}) });

test('v14: Runcrate goes first, then Openference, in front of ds1017, on Luna text and DeepSeek vision chains', () => {
  assert.deepEqual(M.EXTRA_KEYS.slice(0, 8).map(k => k.id), ['cheapllm', 'vultr', 'runcrate', 'openference', 'freemodel', 'llmtr', 'vultrpaid', 'ds1017']);
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  assert.deepEqual(text.map(l => l.surplusKey || l.provider), ['cheapllm', 'vultr', 'runcrate', 'openference', 'freemodel', 'llmtr', 'vultrpaid', 'ds1017', 'cphydrogen', 'cpgemini38', 'numesflash', 'numesergo', 'third', 'tokenharbor', 'fourth', 'fifth', 'surplus', 'freepi', 'cli-proxy']);
  assert.equal(text[0].model, 'deepseek-v4.1-flash-1017');
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  assert.deepEqual(vision.slice(0, 4).map(l => l.surplusKey), ['cheapllm', 'vultr', 'runcrate', 'openference']);
  const noRun = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'runcrate' && id !== 'vultr' && id !== 'cheapllm', settings });
  assert.equal(noRun[0].surplusKey, 'openference', 'no CheapLLM/Vultr/Runcrate key file: Openference first');
  const noKey = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'freemodel' && id !== 'llmtr' && id !== 'runcrate' && id !== 'cheapllm' && !id.startsWith('vultr'), settings });
  assert.equal(noKey[0].surplusKey, 'ds1017', 'no key files: no free legs');
  const off = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings: id => ({ ...settings(id), enabled: id !== 'openference' && id !== 'freemodel' && id !== 'llmtr' && id !== 'runcrate' && id !== 'cheapllm' && !id.startsWith('vultr') }) });
  assert.equal(off[0].surplusKey, 'ds1017', 'knobs enabled false: no free legs');
});

test('v14: the Runcrate request carries only the free model ID, its URL and key; effort max becomes high', async () => {
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id === 'runcrate' ? 'rc-test-key-00000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'runcrate' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash-1017', reasoning_effort: 'max', max_tokens: 1000, messages: img } }));
  assert.equal(seen.url, 'https://api.runcrate.ai/v1/chat/completions');
  assert.equal(seen.apiKey, 'rc-test-key-00000000000000');
  assert.equal(seen.payload.model, 'deepseek-ai/DeepSeek-V4.1-Flash');
  assert.equal(seen.payload.reasoning_effort, 'high');
  assert.equal(M.RUNCRATE.model, 'deepseek-ai/DeepSeek-V4.1-Flash', 'never a paid ID');
});

test('v14: Runcrate 529 overloaded skips 15 s (or a longer Retry-After), free_allowance_used 1 h; the code http_529 alone is enough', () => {
  const now = Date.parse('2026-12-07T11:00:00Z');
  const body = '{"error":{"message":"Free capacity is full right now. RunPass ...","type":"overloaded_error","code":"overloaded","param":null}}';
  assert.equal(M.quotaSkipMs({ detail: { status: 529, body } }, now), 15000);
  assert.equal(M.quotaSkipMs({ code: 'http_529', message: 'stream rejected' }, now), 15000);
  assert.equal(M.quotaSkipMs({ detail: { status: 529, body: '{"error":{"code":"overloaded","retry_after_seconds":40}}' } }, now), 40000);
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: '{"error":{"code":"free_allowance_used"}}' } }, now), 3600000);
  assert.equal(M.quotaSkipMs({ code: 'http_400', detail: { status: 400, body: '{"error":{"code":"invalid_request"}}' } }, now), 0);
});

test('v14: a full Runcrate pool hands over to Openference within the same chain, without retries', async () => {
  let clock = 5_000_000;
  const calls = [];
  const req = M.wrapSurplusRequest(async args => {
    calls.push(String(args.url));
    if (String(args.url).includes('runcrate')) throw Object.assign(Error('stream rejected'), { code: 'http_529', detail: { status: 529, body: '{"error":{"type":"overloaded_error","code":"overloaded"}}' } });
    return 'served';
  }, { readKey: () => null, readExtra: id => (id === 'runcrate' ? 'rc-test-key-00000000000000' : 'of-test-key-0000000000000') });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model, messages: img } }),
    { settings, wait: async () => {}, random: () => 0, now: () => clock });
  const spec = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash-1017', modelOverridden: true };
  M.marketDry.clear();
  const e1 = await attempt({ spec: { ...spec, surplusKey: 'runcrate' }, opts: {} }).catch(err => err);
  assert.equal(e1.code, 'surplus_runcrate_key_exhausted');
  assert.equal(calls.length, 1);
  assert.equal(await attempt({ spec: { ...spec, surplusKey: 'openference' }, opts: {} }), 'served');
  await attempt({ spec: { ...spec, surplusKey: 'runcrate' }, opts: {} }).catch(() => {});
  assert.equal(calls.filter(u => u.includes('runcrate')).length, 1, 'skipped for 15 s');
  clock += 15001;
  await attempt({ spec: { ...spec, surplusKey: 'runcrate' }, opts: {} }).catch(() => {});
  assert.equal(calls.filter(u => u.includes('runcrate')).length, 2, 'tried again after 15 s');
});

test('the request goes to Openference with its key, model name and a mapped reasoning effort', async () => {
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id === 'openference' ? 'of-test-key-0000000000000' : null) });
  const out = await M.keyScope.run({ surplusKey: 'openference' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash-1017', reasoning_effort: 'xhigh', max_tokens: 1000, messages: img } }));
  assert.equal(out, 'ok');
  assert.equal(seen.url, 'https://api.openference.com/v1/chat/completions');
  assert.equal(seen.apiKey, 'of-test-key-0000000000000');
  assert.equal(seen.payload.model, 'DeepSeek-V4.1-Flash-1017-Free');
  assert.equal(seen.payload.reasoning_effort, 'max');
  assert.equal(seen.payload.max_tokens, M.TOKEN_FLOOR, 'the 1017 token floor still applies');
  assert.equal(seen.provider, 'surplus');
  assert.equal(M.toEndpoint({ payload: { model: 'm', reasoning_effort: 'medium' } }, M.OPENFERENCE, 'k').payload.reasoning_effort, 'high');
});

test('quotaSkipMs: 429/402 skip for retry_after (>= 10 s), until resets_at, or 1 h on a credit problem; other errors 0', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const e = (status, body) => ({ detail: { status, body } });
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"rate_limit_exceeded","retry_after_seconds":2}}'), now), 10000);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"rate_limit_exceeded","retry_after_seconds":37}}'), now), 37000);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"daily_usage_exceeded","resets_at":"2026-12-07T12:00:00Z"}}'), now), 2 * 3600000);
  assert.equal(M.quotaSkipMs(e(402, '{"error":{"code":"insufficient_credits"}}'), now), 3600000);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"daily_usage_exceeded","resets_at":"2026-12-09T00:00:00Z"}}'), now), 6 * 3600000, 'at most 6 h');
  assert.equal(M.quotaSkipMs(e(500, 'upstream'), now), 0);
  assert.equal(M.quotaSkipMs(e(400, '{"error":{"code":"streaming_required"}}'), now), 0);
});

test('a 429 hands over at once without retries and skips the leg; ds1017 and the rest of the chain are not affected', async () => {
  let clock = 2_000_000;
  const calls = [];
  const req = M.wrapSurplusRequest(async args => {
    calls.push(args.url || 'surplus');
    if (String(args.url).includes('openference')) throw Object.assign(Error('rate limited'), { code: 'http_429', detail: { status: 429, body: '{"error":{"message":"Rate limited: too many requests in progress","retry_after_seconds":2}}' } });
    return 'served';
  }, { readKey: () => null, readExtra: id => (id === 'openference' ? 'of-test-key-0000000000000' : 'inf_' + id + 'key0000000000000000') });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model, messages: img } }),
    { settings, wait: async () => {}, random: () => 0, now: () => clock });
  const spec = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash-1017', modelOverridden: true, surplusKey: 'openference' };
  M.marketDry.clear();
  const e1 = await attempt({ spec, opts: {} }).catch(err => err);
  assert.equal(e1.code, 'surplus_openference_key_exhausted');
  assert.equal(calls.length, 1, 'one request, no retries');
  const e2 = await attempt({ spec, opts: {} }).catch(err => err);
  assert.equal(e2.code, 'surplus_openference_key_exhausted');
  assert.equal(calls.length, 1, 'within the skip window: no request');
  assert.equal(await attempt({ spec: { ...spec, surplusKey: 'ds1017' }, opts: {} }), 'served', 'the next leg still serves');
  clock += 10001;
  await attempt({ spec, opts: {} }).catch(() => {});
  assert.equal(calls.filter(u => String(u).includes('openference')).length, 2, 'after the skip window Openference is tried again');
});

test('at most maxConcurrent requests in flight; the rest hand over without a request', async () => {
  M.marketDry.clear();
  const release = [];
  let started = 0;
  const req = M.wrapSurplusRequest(async () => { started += 1; await new Promise(r => release.push(r)); return 'ok'; },
    { readKey: () => null, readExtra: () => 'of-test-key-0000000000000' });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model, messages: img } }),
    { settings: id => ({ ...settings(id), maxConcurrent: 2 }), wait: async () => {}, random: () => 0, now: () => 3_000_000 });
  const spec = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash-1017', modelOverridden: true, surplusKey: 'openference' };
  const a = attempt({ spec, opts: {} });
  const b = attempt({ spec, opts: {} });
  await new Promise(r => setImmediate(r));
  const c = await attempt({ spec, opts: {} }).catch(e => e);
  assert.equal(c.code, 'surplus_openference_key_exhausted');
  assert.equal(started, 2, 'the third call made no request');
  assert.ok(M.extraStats.openference.busySkips >= 1);
  release.forEach(r => r());
  assert.deepEqual(await Promise.all([a, b]), ['ok', 'ok']);
  const d = attempt({ spec, opts: {} });
  await new Promise(r => setImmediate(r));
  assert.equal(started, 3, 'slots are free again after the calls finished');
  release.forEach(r => r());
  await d;
});

test('knob: maxConcurrent is read and bounded; the Openference defaults are 0 retries and 5 in flight', () => {
  assert.equal(M.readExtraKnob('x', () => '{"maxConcurrent":3}').maxConcurrent, 3);
  assert.equal(M.readExtraKnob('x', () => '{"maxConcurrent":0}').maxConcurrent, undefined);
  const d = M.EXTRA_KEYS.find(k => k.id === 'openference').defaults;
  assert.equal(d.retries, 0);
  assert.equal(d.maxConcurrent, 5);
  assert.ok(M.OPENFERENCE_KEY.test('fixturekeyfixturekeyfixturekeyfixturekeyfixture1'.replace(/./g, 'a')), 'a 48-character key fits the pattern');
});

test('v15: Token Harbor (free plain V4.1 Flash) runs right after the Surplus 1017 leg, before the paid Surplus keys', () => {
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  const ids = text.map(l => l.surplusKey || l.provider);
  assert.equal(ids.indexOf('third'), ids.indexOf('numesergo') + 1, 'v18: the 98 % key right after the free Numes legs');
  assert.equal(ids.indexOf('tokenharbor'), ids.indexOf('third') + 1);
  assert.equal(ids.indexOf('fourth'), ids.indexOf('tokenharbor') + 1);
  assert.equal(text[ids.indexOf('tokenharbor')].model, 'deepseek-v4.1-flash');
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  assert.ok(vision.some(l => l.surplusKey === 'tokenharbor'), 'vision chains too');
  const noKey = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'tokenharbor', settings });
  assert.ok(!noKey.some(l => l.surplusKey === 'tokenharbor'), 'no key file: no leg');
  const off = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings: id => ({ ...settings(id), enabled: id !== 'tokenharbor' }) });
  assert.ok(!off.some(l => l.surplusKey === 'tokenharbor'), 'knob enabled false: no leg');
});

test('v15: the Token Harbor request carries only the ":free" ID (never billed), its URL and key', async () => {
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id === 'tokenharbor' ? 'th-test-key-00000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'tokenharbor' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash', reasoning_effort: 'xhigh', max_tokens: 1000, messages: img } }));
  assert.equal(seen.url, 'https://tokenharbor.ai/v1/chat/completions');
  assert.equal(seen.apiKey, 'th-test-key-00000000000000');
  assert.equal(seen.payload.model, 'deepseek-v4.1-flash:free');
  assert.equal(seen.payload.reasoning_effort, 'high');
  assert.ok(M.TOKENHARBOR.model.endsWith(':free'), 'never the paid route');
});

test('v15b: Token Harbor weekly allowance spent -> skip 6 h; its short content-policy limit stays a short skip', () => {
  const now = Date.parse('2026-12-07T17:10:00Z');
  const spent = '{"error":{"message":"You\'ve used this period\'s free allowance. Your next rolling 7-day period starts on 14 Dec 2026 at 16:34 UTC. Use the paid model \'deepseek-v4.1-flash\' to keep going"}}';
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: spent } }, now), 6 * 3600000);
  const policy = '{"error":{"message":"deepseek-v4.1-flash is temporarily rate-limited for your account because some recent requests were declined on content-policy grounds."}}';
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: policy } }, now), 10000);
});

test('v15c: knob marketSkipSec brings a market skip back (0-600 s); default none', () => {
  assert.equal(M.readExtraKnob('x', () => '{}').marketSkipSec, undefined);
  assert.equal(M.readExtraKnob('x', () => '{"marketSkipSec":30}').marketSkipSec, 30);
  assert.equal(M.readExtraKnob('x', () => '{"marketSkipSec":9999}').marketSkipSec, undefined);
});

test('v16: the 98 % key runs right after 1017 with the chain model (Luna on text), 1 + 3 tries; marketRetry retries a dry market', async () => {
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  const third = text.find(l => l.surplusKey === 'third');
  assert.equal(third.model, 'gpt-5.6-luna', 'Luna on text chains');
  const calls = [], waits = [];
  const req = M.wrapSurplusRequest(async () => { calls.push(1); if (calls.length < 4) throw Object.assign(Error('rejected'), { code: 'http_404',
    detail: { status: 404, body: '{"error":{"code":"minimum_discount_not_met","message":"No marketplace sellers currently meet the minimum 98% estimated discount"}}' } }); return 'served'; },
    { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model, messages: [{ role: 'user', content: 'x' }] } }),
    { settings: id => ({ ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 0.5, maxWaitSec: 1, marketRetry: id === 'third' }), wait: async ms => { waits.push(ms); }, random: () => 0, now: () => 9_000_000 });
  M.marketDry.clear();
  assert.equal(await attempt({ spec: { provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', surplusKey: 'third' }, opts: {} }), 'served');
  assert.equal(calls.length, 4, '3 dry-market misses retried, the 4th try served');
  assert.deepEqual(waits, [500, 500, 500]);
  calls.length = 0;
  const e = await attempt({ spec: { provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', surplusKey: 'fourth' }, opts: {} }).catch(x => x);
  assert.equal(calls.length, 1, 'keys without marketRetry still hand over at once on a dry market');
  assert.equal(e.code, 'surplus_fourth_key_exhausted');
  assert.equal(M.readExtraKnob('x', () => '{"marketRetry":true}').marketRetry, true);
});

test('v17: cli-proxy Gemini legs (hydrogen, then 3.8 flash) right after 1017, before the 98 % key and every V4.1 Flash leg', async () => {
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  const ids = text.map(l => l.surplusKey || l.provider);
  assert.deepEqual(ids.slice(ids.indexOf('ds1017'), ids.indexOf('ds1017') + 6), ['ds1017', 'cphydrogen', 'cpgemini38', 'numesflash', 'numesergo', 'third']);
  assert.ok(ids.indexOf('cpgemini38') < ids.indexOf('tokenharbor'));
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  const vids = vision.map(l => l.surplusKey || l.provider);
  assert.ok(vids.indexOf('cphydrogen') > vids.indexOf('ds1017') && vids.indexOf('cpgemini38') < vids.indexOf('third'), 'vision: before the Flash legs');
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id.startsWith('cp') ? 'cp-test-key-000000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'cphydrogen' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'gemini-4-hydrogen', reasoning_effort: 'xhigh', messages: img } }));
  assert.equal(seen.url, 'https://cli-proxy.example.org/v1/chat/completions');
  assert.equal(seen.payload.model, 'gemini-4-hydrogen-xhigh');
  assert.equal(seen.payload.reasoning_effort, 'high');
  await M.keyScope.run({ surplusKey: 'cpgemini38' }, () => req({ provider: 'surplus', payload: { model: 'gemini-3.8-flash', messages: img } }));
  assert.equal(seen.payload.model, 'gemini-3.8-flash-tiered');
});

test('v17: cli-proxy "no auth available" pauses the leg 5 min, an exhausted quota 10 min', () => {
  const now = Date.parse('2026-12-07T21:00:00Z');
  assert.equal(M.quotaSkipMs({ detail: { status: 503, body: '{"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}' } }, now), 300000);
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: '{"error":{"status":"RESOURCE_EXHAUSTED","message":"You have exhausted your capacity on this model."}}' } }, now), 600000);
});

test('v17d: cli-proxy Gemini "No capacity available" pauses 60 s, "Verify your account" not at all (owner)', () => {
  const now = Date.parse('2026-12-08T07:00:00Z');
  assert.equal(M.quotaSkipMs({ detail: { status: 503, body: '{"error":{"code":503,"message":"No capacity available for model gemini-4-hydrogen-xhigh on the server","status":"UNAVAILABLE"}}' } }, now), 60000);
  assert.equal(M.quotaSkipMs({ detail: { status: 403, body: '{"error":{"code":403,"message":"Verify your account to continue.","status":"PERMISSION_DENIED"}}' } }, now), 0);
});

test('v18: Numes free Flash + Ergo on Luna text chains only, after the Gemini legs and before every paid key', async () => {
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  const ids = text.map(l => l.surplusKey || l.provider);
  assert.deepEqual(ids.slice(ids.indexOf('cpgemini38'), ids.indexOf('cpgemini38') + 4), ['cpgemini38', 'numesflash', 'numesergo', 'third']);
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  assert.ok(!vision.some(l => /^numes/.test(l.surplusKey || '')), 'no image input at Numes: never on vision chains');
  const unknown = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  assert.ok(!unknown.some(l => /^numes/.test(l.surplusKey || '')), 'not on DeepSeek-first chains with unknown pipeline either');
  const noKey = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && !id.startsWith('numes'), settings });
  assert.ok(!noKey.some(l => /^numes/.test(l.surplusKey || '')), 'no key file: no leg');
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id.startsWith('numes') ? 'nm-test-key-000000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'numesflash' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash', reasoning_effort: 'xhigh', messages: [{ role: 'user', content: 'x' }] } }));
  assert.equal(seen.url, 'https://api.numes.ai/api/v1/chat/completions');
  assert.equal(seen.apiKey, 'nm-test-key-000000000000000');
  assert.equal(seen.payload.model, 'deepseek/deepseek-v4.1-flash:free');
  assert.equal(seen.payload.reasoning_effort, 'max'); // v25k: Numes Flash always max
  await M.keyScope.run({ surplusKey: 'numesergo' }, () => req({ provider: 'surplus', payload: { model: 'ergo-1.0', messages: [{ role: 'user', content: 'x' }] } }));
  assert.equal(seen.payload.model, 'amazon/ergo-1.0:free');
  assert.ok(M.NUMES_FLASH.model.endsWith(':free') && M.NUMES_ERGO.model.endsWith(':free'), 'only free IDs');
  const now = Date.parse('2026-12-08T09:00:00Z');
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: '{"error":{"message":"provider capacity is exhausted"}}' } }, now), 0, '429 capacity: no skip, the leg retries (v25f)');
});

test('v20: CheapLLM (free beta 1017) goes first on text and vision chains; its URL, key and model', async () => {
  assert.equal(M.EXTRA_KEYS[0].id, 'cheapllm');
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  assert.equal(text[0].surplusKey, 'cheapllm');
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  assert.equal(vision[0].surplusKey, 'cheapllm');
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id === 'cheapllm' ? 'cheap-test-key-000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'cheapllm' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash-1017', reasoning_effort: 'xhigh', messages: img } }));
  assert.equal(seen.url, 'https://cheapllm.shop/v1/chat/completions');
  assert.equal(seen.apiKey, 'cheap-test-key-000000000000');
  assert.equal(seen.payload.model, 'deepseek-v4.1-flash-1017');
  assert.equal(seen.payload.reasoning_effort, 'high');
  const off = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings: id => ({ ...settings(id), enabled: id !== 'cheapllm' }) });
  assert.equal(off[0].surplusKey, 'vultr', 'knob enabled false: CheapLLM leg gone');
  assert.equal(M.EXTRA_KEYS[0].defaults.maxConcurrent, 1, 'one request at a time per account');
  const now = Date.parse('2026-12-08T11:50:00Z');
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: '{"error":{"message":"Free tier used up for this hour (25000 input / 5000 output tokens)."}}' } }, now), 3600000);
  assert.equal(M.quotaSkipMs({ detail: { status: 429, body: '{"error":{"message":"This account already has a request running. Wait for its answer"}}' } }, now), 10000);
});

test('v19c: knob text:false keeps a leg on vision chains only (owner: free Vultr for the token-heavy vision calls)', () => {
  assert.equal(M.readExtraKnob('x', () => '{"text":false}').text, false);
  assert.equal(M.readExtraKnob('x', () => '{}').text, undefined, 'default: text chains too');
  const knob = id => ({ ...settings(id), ...(id === 'vultr' ? { text: false } : {}) });
  const noCheap = id => id !== 'cheapllm';
  const text = M.withExtraKeyLegs([luna, cli], { has: noCheap, settings: knob });
  assert.ok(!text.some(l => l.surplusKey === 'vultr'), 'Luna text chain: no free Vultr leg');
  assert.equal(text[0].surplusKey, 'runcrate');
  assert.ok(text.some(l => l.surplusKey === 'vultrpaid'), 'paid Vultr keeps text calls');
  const vision = M.withExtraKeyLegs([deep, cli], { has: noCheap, settings: knob, pipeline: 'vision' });
  assert.equal(vision[0].surplusKey, 'vultr', 'vision chain: free Vultr first');
  const unknown = M.withExtraKeyLegs([deep, cli], { has: noCheap, settings: knob });
  assert.equal(unknown[0].surplusKey, 'vultr');
  assert.equal(unknown[0].surplusVisionOnly, true, 'unknown pipeline: checked per request (no image -> no request)');
});

test('v19: Vultr free 1017 right after Openference, before the paid ds1017 leg, on text and vision chains; only the :free ID', async () => {
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings });
  const ids = text.map(l => l.surplusKey || l.provider);
  assert.deepEqual(ids.slice(0, 8), ['cheapllm', 'vultr', 'runcrate', 'openference', 'freemodel', 'llmtr', 'vultrpaid', 'ds1017'], 'v19b: free Vultr first (owner); v20: CheapLLM in front');
  const vision = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings, pipeline: 'vision' });
  assert.deepEqual(vision.slice(0, 7).map(l => l.surplusKey), ['cheapllm', 'vultr', 'runcrate', 'openference', 'freemodel', 'vultrpaid', 'ds1017'], 'v23: llmtr only on text chains');
  const paidOff = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id), settings: id => ({ ...settings(id), enabled: id !== 'vultrpaid' }) });
  assert.ok(!paidOff.some(l => l.surplusKey === 'vultrpaid') && paidOff.some(l => l.surplusKey === 'vultr'), 'paid leg has its own off switch');
  assert.equal(M.EXTRA_KEYS.find(k => k.id === 'vultr').defaults.maxConcurrent, 4);
  let seen = null;
  const req = M.wrapSurplusRequest(async args => { seen = args; return 'ok'; }, { readKey: () => null, readExtra: id => (id.startsWith('vultr') ? 'VU-TEST-KEY-0000000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'vultr' }, () => req({ provider: 'surplus', url: 'https://api.surplusintelligence.ai/v1/chat/completions', apiKey: 'inf_x',
    payload: { model: 'deepseek-v4.1-flash-1017', reasoning_effort: 'max', max_tokens: 1000, messages: img } }));
  assert.equal(seen.url, 'https://api.vultrinference.com/v1/chat/completions');
  assert.equal(seen.apiKey, 'VU-TEST-KEY-0000000000000000');
  assert.equal(seen.payload.model, 'deepseek-v4.1-flash-1017:free');
  assert.equal(seen.payload.reasoning_effort, 'high');
  assert.ok(M.VULTR.model.endsWith(':free'), 'never the billed ID');
  await M.keyScope.run({ surplusKey: 'vultrpaid' }, () => req({ provider: 'surplus', payload: { model: 'deepseek-v4.1-flash-1017', reasoning_effort: 'xhigh', messages: img } }));
  assert.equal(seen.url, 'https://api.vultrinference.com/v1/chat/completions');
  assert.equal(seen.payload.model, 'deepseek-v4.1-flash-1017', 'paid leg: the billed 1017 on the gifted credit (owner)');
  assert.equal(seen.payload.reasoning_effort, 'xhigh', 'native efforts');
});
