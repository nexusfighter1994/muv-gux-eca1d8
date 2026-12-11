'use strict';
const test = require('node:test');
const assert = require('node:assert');
const m = require('../node/media-fixes.cjs');

const on = () => ({ fishWait: true, openluxAlpha: true, mattePrimary: 'lucataco/remove-bg' });
const off = () => ({ fishWait: false, openluxAlpha: false, mattePrimary: '' });

test('Fish: transient errors wait and retry until the request works; waits grow 15 s, 30 s, 60 s, then 120 s', async () => {
  const sleeps = []; let tries = 0;
  const run = async (key, fn) => fn();
  const w = m.wrapFishTts(run, { sleep: async ms => { sleeps.push(ms); }, knob: on });
  const out = await w('k', async () => { tries++; if (tries < 6) throw Object.assign(new Error('HTTP 503: no datacenter currently serves this service'), { code: 'http_503' }); return 'audio'; }, { label: 'voiceover' });
  assert.strictEqual(out, 'audio');
  assert.deepStrictEqual(sleeps, [15000, 30000, 60000, 120000, 120000]);
});

test('Fish: 4xx (bad key, no credit) fails at once, no wait', async () => {
  let tries = 0; const sleeps = [];
  const w = m.wrapFishTts(async (k, fn) => fn(), { sleep: async ms => { sleeps.push(ms); }, knob: on });
  await assert.rejects(w('k', async () => { tries++; throw Object.assign(new Error('HTTP 401'), { code: 'http_401' }); }), /401/);
  assert.strictEqual(tries, 1); assert.deepStrictEqual(sleeps, []);
});

test('Fish: dropped connections and "drained" count as transient; knob fishWait false fails at once', async () => {
  assert.ok(m.isTransientFish({ message: 'terminated' }));
  assert.ok(m.isTransientFish({ code: 'ECONNRESET' }));
  assert.ok(m.isTransientFish({ message: '503 service is drained' }));
  assert.ok(!m.isTransientFish({ code: 'http_402', message: 'no credit' }));
  let tries = 0;
  const w = m.wrapFishTts(async (k, fn) => fn(), { sleep: async () => {}, knob: off });
  await assert.rejects(w('k', async () => { tries++; throw Object.assign(new Error('x'), { code: 'http_503' }); }));
  assert.strictEqual(tries, 1);
});

test('Fish: gives up after the 6 h cap', async () => {
  let t = 0; let tries = 0;
  const w = m.wrapFishTts(async (k, fn) => fn(), { sleep: async ms => { t += ms; }, now: () => t, knob: on });
  await assert.rejects(w('k', async () => { tries++; throw Object.assign(new Error('x'), { code: 'http_503' }); }));
  assert.ok(t >= m.FISH.capMs && t < m.FISH.capMs + m.FISH.maxMs + 1, String(t));
  assert.ok(tries > 100);
});

test('Openlux: gpt-image-2.5/2.6 routes join the native-alpha path; other models and providers use the stock rule', () => {
  const stock = route => (route.provider === 'cli-proxy' ? 'gpt-image-2.5-flare' : null);
  const w = m.openluxAlpha({ qn: stock, render: () => {}, http: () => {} }, { knob: on });
  assert.strictEqual(w.qn({ provider: 'openlux', model: 'gpt-image-2.5-flare' }), 'gpt-image-2.5-flare');
  assert.strictEqual(w.qn({ provider: 'openlux', model: 'gpt-image-2.6-sunburst-c' }), 'gpt-image-2.6-sunburst-c');
  assert.strictEqual(w.qn({ provider: 'openlux', model: 'gpt-image-2' }), null);
  assert.strictEqual(w.qn({ provider: 'cli-proxy', model: 'gpt-image-2.5-flare' }), 'gpt-image-2.5-flare');
  const o = m.openluxAlpha({ qn: stock, render: () => {}, http: () => {} }, { knob: off });
  assert.strictEqual(o.qn({ provider: 'openlux', model: 'gpt-image-2.5-flare' }), null);
});

test('Openlux: a transparent request goes out as background transparent + PNG; opaque requests and other hosts stay as they are', async () => {
  const seen = [];
  const http = async (url, g) => { seen.push({ url, json: g.json && { ...g.json } }); return {}; };
  let w;
  const render = async a => w.http('https://api.openlux.ai/v1/images/generations', { json: { model: a.route.model, background: 'opaque', output_format: 'jpeg', output_compression: 90 } });
  w = m.openluxAlpha({ qn: () => null, render, http }, { knob: on });
  await w.render({ route: { provider: 'openlux', model: 'gpt-image-2.5-flare' }, background: 'transparent', outputFormat: 'png' });
  await w.render({ route: { provider: 'openlux', model: 'gpt-image-2.5-flare' }, background: 'opaque', outputFormat: 'jpeg' });
  await w.http('https://api.surplusintelligence.ai/v1/images/generations', { json: { background: 'opaque' } });
  assert.deepStrictEqual(seen[0].json, { model: 'gpt-image-2.5-flare', background: 'transparent', output_format: 'png' });
  assert.strictEqual(seen[1].json.background, 'opaque');
  assert.strictEqual(seen[2].json.background, 'opaque');
});

test('Matte: lucataco becomes the primary model and gets only its image input; other models untouched', async () => {
  const calls = [];
  const client = { runPrediction: async (model, input) => { calls.push([model, input]); return { output: 'x' }; } };
  assert.strictEqual(m.mattePrimary(client, { knob: on }), 'lucataco/remove-bg');
  await client.runPrediction('lucataco/remove-bg', { image: 'u', format: 'png', reverse: false, threshold: 0, background_type: 'rgba' });
  await client.runPrediction('bria/remove-background', { image: 'u', preserve_alpha: true });
  assert.deepStrictEqual(calls[0], ['lucataco/remove-bg', { image: 'u' }]);
  assert.deepStrictEqual(calls[1][1], { image: 'u', preserve_alpha: true });
  const before = client.runPrediction;
  m.mattePrimary(client, { knob: on });
  assert.strictEqual(client.runPrediction, before, 'not wrapped twice');
  assert.strictEqual(m.mattePrimary({ runPrediction: async () => {} }, { knob: off }), null);
});
