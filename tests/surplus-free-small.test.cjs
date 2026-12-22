'use strict';
// v25 (2026-12-13): Munito, Apinex and Beatapi - small free plans in front of every paid key.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../node/surplus-model-keys.cjs');
const luna = { provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', effort: 'medium' };
const deep = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash', effort: 'high' };
const defaults = id => ({ ...M.EXTRA_DEFAULTS, ...(M.EXTRA_KEYS.find(k => k.id === id)?.defaults || {}) });
const HAVE = ['zro', 'experiential', 'munito', 'apinex', 'beatapi', 'freepi', 'numesflash', 'ds1017', 'third', 'fourth', 'fifth'];
const ids = legs => legs.map(l => l.surplusKey || l.provider);

test('v25: free plans run before the first paid key; Apinex never sees images', () => {
  const o = { has: id => HAVE.includes(id), settings: defaults };
  assert.deepEqual(ids(M.withExtraKeyLegs([luna], o)), ['experiential', 'munito', 'numesflash', 'zro', 'beatapi', 'apinex', 'freepi', 'ds1017', 'third', 'fourth', 'fifth', 'surplus']);
  assert.deepEqual(ids(M.withExtraKeyLegs([deep], { ...o, pipeline: 'vision' })), ['experiential', 'munito', 'zro', 'beatapi', 'freepi', 'ds1017', 'third', 'fourth', 'fifth', 'surplus']);
  assert.equal(M.withExtraKeyLegs([luna], o).find(l => l.surplusSmart).surplusKey, 'ds1017', 'the price plan stays on the first paid key');
});

test('v25: only the free model IDs go out, each to its own host with its own key', () => {
  for (const [e, url, model] of [[M.MUNITO, 'https://api.eu.munito.ai/', 'deepseek-ai/deepseek-v4.1-flash-1017'], [M.APINEX, 'https://api.apinex.bond/', 'free/deepseek-v4.1-flash'], [M.BEATAPI, 'https://api.beatapi.io/', 'deepseek-v4.1-flash-free'], [M.EXPERIENTIAL, 'https://api.experientiallabs.ai/', 'deepseek-v4.1-flash-1017:free'], [M.ZRO, 'https://zro.moonmath.ai/', 'deepseek-v4.1-flash']]) {
    const out = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', reasoning_effort: 'xhigh', messages: [] } }, e, 'own-key');
    assert.ok(out.url.startsWith(url)); assert.equal(out.apiKey, 'own-key'); assert.equal(out.payload.model, model); assert.equal(out.payload.reasoning_effort, e === M.APINEX ? 'max' : 'high', 'v25k: Apinex always max');
  }
});

test('v25: a spent Munito day sleeps until 00:01 UTC, Beatapi waits its minute, Apinex subscription 402 an hour', () => {
  const now = Date.parse('2026-12-13T18:30:00Z'), e = (status, body) => ({ detail: { status, body } });
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"free_daily_limit_exceeded"}}'), now), Date.parse('2026-12-14T00:01:00Z') - now);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"rate_limit_exceeded","retryable":true,"retry_after_seconds":60}}'), now), 60000);
  const midnight = Date.parse('2026-12-14T00:01:00Z') - now;
  assert.equal(M.quotaSkipMs(e(429, '{"code":"daily_cap","message":"Per-user daily cap of $5.00 reached; resets at UTC midnight"}'), now), midnight, 'Freepi');
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"free_limit_reached","message":"free_limit_reached: you used this model\'s free allowance of about 1,000,000 tokens today."}}'), now), midnight);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":"free_limit_reached","message":"free allowance of about 750,000 tokens this hour"}}'), now), 31 * 60000);
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"message":"org_token_rate_limit_day: Free core models share 1,000,000 input + output tokens per UTC day on the Free plan ... It resets at 00:00 UTC on Dec 14."}}'), now), midnight, 'Experiential');
  assert.equal(M.quotaSkipMs(e(429, '{"error":{"code":429,"message":"provider capacity is exhausted","metadata":{"error_type":"provider_overloaded"}}}'), now), 0, 'Numes: retries instead of a pause');
  assert.equal(M.quotaSkipMs(e(403, '{"error":{"message":"Insufficient balance.","code":"insufficient_user_quota"}}'), now), 600000, 'TokenRouter: free allowance empty');
  assert.equal(M.quotaSkipMs(e(503, '{"error":{"message":"This model is undergoing maintenance.","code":"model_maintenance"}}'), now), 300000);
  assert.equal(M.quotaSkipMs(e(403, '{"error":{"message":"forbidden"}}'), now), 0, 'another 403 is no quota');
  assert.equal(M.quotaSkipMs(e(402, '{"error":{"type":"billing_error"}}'), now), 3600000);
  assert.equal(M.quotaSkipMs(e(502, '{"error":{"code":"upstream_error"}}'), now), 0, 'one server error does not pause the leg');
  assert.equal(M.quotaSkipMs(e(502, '{"error":{"message":"Generation failed before the first token. Retry the request."}}'), now), 120000);
  assert.equal(M.quotaSkipMs(e(503, '{"error":{"message":"Free usage runs at lower priority, and capacity is full right now."}}'), now), 120000);
});

test('v25: requests per minute are counted before a request is made', async () => {
  let t = 1e12, calls = 0;
  const attempt = M.wrapAttempt(async () => { calls++; return 'ok'; }, { now: () => t, wait: async () => {}, random: () => 0, settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 0, maxConcurrent: 9, rpm: 2 }) });
  const go = () => attempt({ spec: { ...luna, surplusKey: 'beatapi' }, opts: {} });
  await go(); await go(); await assert.rejects(go(), { code: 'surplus_beatapi_key_exhausted' }); assert.equal(calls, 2);
  assert.equal(M.extraStats.beatapi.rpmSkips, 1); t += 61001; await go(); assert.equal(calls, 3);
});

test('v25: knob rpm is read and bounded', () => {
  const k = v => M.readExtraKnob('x', () => JSON.stringify({ rpm: v }), { ...M.EXTRA_DEFAULTS, rpm: 14 }).rpm;
  assert.equal(k(5), 5); assert.equal(k(0), 14); assert.equal(k('9'), 14); assert.equal(k(5000), 14);
});

test('v25f: Numes repeats a full pool three times after 0.5 s, anything else hands over at once', async () => {
  const full = () => Object.assign(new Error('provider capacity is exhausted'), { code: 'http_429', detail: { status: 429, body: '{"error":{"message":"provider capacity is exhausted"}}' } });
  const waits = []; let calls = 0, mode = [];
  const attempt = M.wrapAttempt(async () => { calls++; const m = mode.shift(); if (m === 'ok') return 'ok'; throw m === 'full' ? full() : Object.assign(new Error('timed out'), { code: 'timeout' }); },
    { wait: async ms => { waits.push(ms); }, random: () => 0, settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 0.5, maxWaitSec: 0.5, maxConcurrent: 12 }) });
  const go = m => { mode = m; calls = 0; waits.length = 0; return attempt({ spec: { ...luna, surplusKey: 'numesflash' }, opts: {} }); };
  assert.equal(await go(['full', 'full', 'ok']), 'ok'); assert.equal(calls, 3); assert.deepEqual(waits, [500, 500]);
  await assert.rejects(go(['full', 'full', 'full', 'full', 'ok']), { code: 'surplus_numesflash_key_exhausted' }); assert.equal(calls, 4); assert.deepEqual(waits, [500, 500, 500]);
  assert.equal(await go(['ok']), 'ok', 'no pause after a full pool');
  await assert.rejects(go(['timeout', 'ok']), { code: 'surplus_numesflash_key_exhausted' }); assert.equal(calls, 1);
});

test('v25g: knob skipKinds keeps big steps off a leg without a request', async () => {
  let calls = 0;
  const before = M.extraStats.freepi.kindSkips || 0;
  const attempt = M.wrapAttempt(async () => { calls++; return 'ok'; }, { wait: async () => {}, random: () => 0,
    settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 0, maxConcurrent: 20, skipKinds: ['visualPlannerDocs', 'thumbnailPromptWriter'] }) });
  const go = kind => attempt({ spec: { ...deep, surplusKey: 'freepi' }, kind, opts: {} });
  await assert.rejects(go('visualPlannerDocs'), { code: 'surplus_freepi_key_exhausted' });
  assert.equal(calls, 0, 'no request for a skipped step');
  assert.equal(await go('brollSegmentScorerFrames'), 'ok');
  assert.equal(calls, 1);
  assert.equal((M.extraStats.freepi.kindSkips || 0) - before, 1);
  const k = v => M.readExtraKnob('x', () => JSON.stringify({ skipKinds: v }), { ...M.EXTRA_DEFAULTS }).skipKinds;
  assert.deepEqual(k(['a', 'b']), ['a', 'b']); assert.equal(k('a'), undefined); assert.equal(k(['a', 3]), undefined);
});

test('v25i: Tenstorrent 1017 runs after Munito on text chains only, its own host, key and free model id', () => {
  const have = [...HAVE, 'tenstorrent', 'megaseek'];
  const o = { has: id => have.includes(id), settings: defaults };
  const text = ids(M.withExtraKeyLegs([luna], o));
  assert.deepEqual(text.slice(0, 6), ['experiential', 'munito', 'tenstorrent', 'megaseek', 'numesflash', 'zro']);
  assert.ok(!ids(M.withExtraKeyLegs([deep], { ...o, pipeline: 'vision' })).includes('megaseek'), 'Megaseek text only');
  const withSb = ids(M.withExtraKeyLegs([luna], { has: id => [...have, 'sandbase'].includes(id), settings: defaults }));
  assert.deepEqual(withSb.slice(withSb.indexOf('tenstorrent'), withSb.indexOf('tenstorrent') + 3), ['tenstorrent', 'sandbase', 'megaseek']);
  const sb = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', messages: [] } }, M.SANDBASE, 'own-key');
  assert.equal(sb.payload.model, 'deepseek/deepseek-v4.1-flash-1214:free', 'only the free id');
  const ms = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', messages: [] } }, M.MEGASEEK, 'own-key');
  assert.ok(ms.url.startsWith('https://api.megaseek.dev/v1/')); assert.equal(ms.payload.model, 'deepseek-v4.1-flash');
  assert.ok(!ids(M.withExtraKeyLegs([deep], { ...o, pipeline: 'vision' })).includes('tenstorrent'), 'no images: at most 4 per request there');
  const out = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', reasoning_effort: 'medium', messages: [] } }, M.TENSTORRENT, 'own-key');
  assert.ok(out.url.startsWith('https://console.tenstorrent.com/v1/')); assert.equal(out.apiKey, 'own-key');
  assert.equal(out.payload.model, 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
  const d = defaults('tenstorrent'); assert.equal(d.rpm, 9); assert.equal(d.maxConcurrent, 2); assert.equal(d.vision, false);
});

test('v25i: the dead kieai Luna leg becomes cli-proxy gpt-6.1-terra; dropped when cli-proxy Luna is already there; off file', () => {
  const kie = { provider: 'kieai', id: 'kieai', model: 'gpt-6-luna', effort: 'low' };
  const orf = { provider: 'openrouter', id: 'openrouter', model: 'google/gemini-3-flash-preview' };
  const out = M.kieLunaToCliProxy([deep, orf, kie], { off: () => false });
  assert.deepEqual(out.map(l => l.provider + ':' + l.model), ['surplus:deepseek-v4.1-flash', 'openrouter:google/gemini-3-flash-preview', 'cli-proxy:gpt-6.1-terra']);
  assert.equal(out[2].id, 'cliProxy'); assert.equal(out[2].effort, 'low');
  const cli = { provider: 'cli-proxy', id: 'cliProxy', model: 'gpt-6-luna' };
  assert.deepEqual(M.kieLunaToCliProxy([cli, kie], { off: () => false }).map(l => l.provider), ['cli-proxy']);
  const keep = [deep, kie]; assert.equal(M.kieLunaToCliProxy(keep, { off: () => true }), keep);
  const other = [deep, { provider: 'kieai', model: 'gpt-6.1-terra' }]; assert.equal(M.kieLunaToCliProxy(other, { off: () => false }), other, 'other Kie models untouched');
});

test('v25j: TokenRouter 1214-free right behind Sandbase, text only, only the -free id', () => {
  const have = [...HAVE, 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'];
  const o = { has: id => have.includes(id), settings: defaults };
  const text = ids(M.withExtraKeyLegs([luna], o));
  assert.deepEqual(text.slice(text.indexOf('tenstorrent'), text.indexOf('tenstorrent') + 4), ['tenstorrent', 'sandbase', 'tokenrouter', 'megaseek']);
  assert.ok(!ids(M.withExtraKeyLegs([deep], { ...o, pipeline: 'vision' })).includes('tokenrouter'), 'text only');
  const tr = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', messages: [] } }, M.TOKENROUTER, 'own-key');
  assert.ok(tr.url.startsWith('https://api.tokenrouter.com/v1/'));
  assert.equal(tr.payload.model, 'deepseek/deepseek-v4.1-flash-1214-free', 'only the free id');
  const trm = M.toEndpoint({ apiKey: 'inf_x', url: 'https://api.surplusintelligence.ai/', payload: { model: 'gpt-6-luna', reasoning_effort: 'medium', messages: [] } }, M.TOKENROUTER, 'own-key');
  assert.ok(['none', 'low', 'high', 'max'].includes(trm.payload.reasoning_effort), 'TokenRouter efforts: none/low/high/max, got ' + trm.payload.reasoning_effort);
  assert.equal(M.VERSION, 'surplus-model-keys-v25m');
});

test('v25l: Luna effort knob raises every Surplus Luna leg, leaves others', () => {
  const chain = [{ provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', effort: 'medium' }, { provider: 'surplus', id: 'surplus#4', surplusKey: 'fourth', model: 'gpt-6-luna', effort: 'medium' },
    { provider: 'surplus', id: 'x', model: 'deepseek-v4.1-flash', effort: 'medium' }, { provider: 'cli-proxy', id: 'cliProxy', model: 'gpt-6.1-terra', effort: 'medium' }];
  const out = M.withLunaEffort(chain, 'xhigh');
  assert.deepEqual(out.map(l => l.effort), ['xhigh', 'xhigh', 'medium', 'medium']);
  assert.equal(out[0].effortOverridden, true);
  assert.equal(M.withLunaEffort(chain, null), chain, 'knob off: unchanged');
  assert.equal(M.lunaEffort(Date.now() + 1e9, () => '{"enabled":true,"effort":"xhigh"}'), 'xhigh');
  assert.equal(M.lunaEffort(Date.now() + 2e9, () => '{"enabled":true,"effort":"ultra"}'), null, 'unknown effort ignored');
  assert.equal(M.lunaEffort(Date.now() + 3e9, () => { throw new Error('missing'); }), null);
});
