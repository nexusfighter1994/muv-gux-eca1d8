'use strict';
// v21: Freepi free plain-Flash leg after Token Harbor, and the x-ad-context: none header on every request to its host.
const test = require('node:test');
const assert = require('node:assert');
const m = require('../node/surplus-model-keys.cjs');

test('v21b: freepi runs behind every Surplus leg, before the other providers', () => {
  const luna = { provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', effort: 'medium' };
  const cli = { provider: 'cli-proxy', id: 'cli', model: 'x' };
  const settings = id => ({ ...m.EXTRA_DEFAULTS, retries: 0, enabled: true, freeFirst: false });
  const out = m.withExtraKeyLegs([luna, cli], { has: id => ['ds1017', 'third', 'fourth', 'fifth', 'freepi'].includes(id), settings });
  assert.deepStrictEqual(out.map(l => l.surplusKey || l.provider), ['ds1017', 'third', 'fourth', 'fifth', 'surplus', 'freepi', 'cli-proxy']);
  const only = m.withExtraKeyLegs([luna], { has: id => id === 'freepi', settings });
  assert.deepStrictEqual(only.map(l => l.surplusKey || l.provider), ['surplus', 'freepi']);
  const leg = m.EXTRA_KEYS.find(k => k.id === 'freepi');
  assert.strictEqual(leg.afterSurplus, true);
  assert.strictEqual(leg.endpoint.url, 'https://inference.freepi.ai/v1/chat/completions');
  assert.strictEqual(leg.endpoint.model, 'deepseek-v4.1-flash');
  assert.strictEqual(leg.defaults.retries, 0);
});

test('toEndpoint sends the free model id and maps effort', () => {
  const out = m.toEndpoint({ provider: 'surplus', payload: { model: 'gpt-6-luna', reasoning_effort: 'xhigh', messages: [] } }, m.FREEPI, 'ak_x');
  assert.strictEqual(out.url, m.FREEPI.url);
  assert.strictEqual(out.payload.model, 'deepseek-v4.1-flash');
  assert.strictEqual(out.payload.reasoning_effort, 'high');
  assert.strictEqual(out.apiKey, 'ak_x');
});

test('fetch wrapper adds x-ad-context only for the Freepi host', async () => {
  const seen = [];
  const base = async (input, init) => { seen.push({ url: String(input), h: new Headers(init?.headers) }); return { ok: true }; };
  const f = m.withFreepiAdHeader(base);
  await f('https://inference.freepi.ai/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer k', 'content-type': 'application/json' } });
  await f('https://api.example.com/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer k' } });
  assert.strictEqual(seen[0].h.get('x-ad-context'), 'none');
  assert.strictEqual(seen[0].h.get('authorization'), 'Bearer k');
  assert.strictEqual(seen[0].h.get('content-type'), 'application/json');
  assert.strictEqual(seen[1].h.get('x-ad-context'), null);
  assert.strictEqual(m.withFreepiAdHeader(f), f, 'not wrapped twice');
});

test('installFreepiAdHeader wraps once', () => {
  const target = { fetch: async () => ({}) };
  assert.strictEqual(m.installFreepiAdHeader(target), true);
  assert.strictEqual(m.installFreepiAdHeader(target), false);
  assert.ok(target.fetch.__vfFreepiAdHeader);
});

test('v22: freemodel (free 1017) runs right after openference; a 402 sleeps the leg an hour', () => {
  const ids = m.EXTRA_KEYS.map(k => k.id);
  assert.strictEqual(ids.indexOf('freemodel'), ids.indexOf('openference') + 1);
  assert.ok(ids.indexOf('freemodel') < ids.indexOf('ds1017'));
  const leg = m.EXTRA_KEYS.find(k => k.id === 'freemodel');
  assert.strictEqual(leg.endpoint.url, 'https://freemodel.in/v1/chat/completions');
  assert.strictEqual(leg.endpoint.model, 'deepseek-v4.1-flash-1017');
  assert.strictEqual(m.quotaSkipMs({ detail: { status: 402, body: '{"error":"plan tokens used up"}' } }, 0), 3600000);
  assert.strictEqual(m.quotaSkipMs({ detail: { status: 429, body: 'rate limited' } }, 0), 10000);
});

test('v23: llmtr muse leg only on text chains, after freemodel, empty system messages dropped', () => {
  const ids = m.EXTRA_KEYS.map(k => k.id);
  assert.strictEqual(ids.indexOf('llmtr'), ids.indexOf('freemodel') + 1);
  assert.ok(ids.indexOf('llmtr') < ids.indexOf('ds1017'));
  const leg = m.EXTRA_KEYS.find(k => k.id === 'llmtr');
  assert.strictEqual(leg.visionOnly, undefined);
  assert.strictEqual(leg.model, 'deepseek-v4.1-flash-1017', 'v23b: a model name the price gate accepts');
  assert.strictEqual(leg.onlyIf({ provider: 'surplus', model: 'deepseek-v4.1-flash' }), false);
  assert.strictEqual(leg.onlyIf({ provider: 'surplus', model: 'gpt-6-luna' }), true);
  const out = m.toEndpoint({ payload: { model: 'gpt-6-luna', reasoning_effort: 'xhigh', messages: [{ role: 'system', content: '' }, { role: 'user', content: 'hi' }] } }, m.LLMTR, 'llmtr-x');
  assert.strictEqual(out.payload.model, 'meta/muse-ember-1.1-free');
  assert.strictEqual(out.payload.reasoning_effort, 'xhigh');
  assert.deepStrictEqual(out.payload.messages, [{ role: 'user', content: 'hi' }]);
  const keep = m.toEndpoint({ payload: { model: 'x', messages: [{ role: 'system', content: '' }] } }, m.FREEMODEL, 'k');
  assert.strictEqual(keep.payload.messages.length, 1, 'other endpoints unchanged');
});
