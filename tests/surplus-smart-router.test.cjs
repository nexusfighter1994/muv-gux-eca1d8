'use strict';
// v24 live price routing (2026-12-12): the plan is asked once per call in front of the first paid Surplus leg; no plan, a stale
// plan or failed asks leave the old chain exactly as it was.
const test = require('node:test'), assert = require('node:assert');
const M = require('../node/surplus-model-keys.cjs');
const LUNA = { provider: 'surplus', id: 'surplus', model: 'gpt-6-luna', effort: 'medium' };
const FLASH = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash', effort: 'high' };
const PAID = ['ds1017', 'third', 'fourth', 'fifth'];
const on = { has: id => PAID.includes(id), settings: () => ({ enabled: true, retries: 0, minWaitSec: 0, maxWaitSec: 0 }) };
const plan = (kinds, over = {}) => ({ enabled: true, at: Date.now(), kinds, ...over });
const market = () => Object.assign(new Error('x'), { detail: { status: 404, body: 'minimum_discount_not_met' } });

function harness(answers, thePlan, { keys = PAID } = {}) {
  const requests = [];
  const request = M.wrapSurplusRequest(async a => { requests.push({ url: a.url, key: a.apiKey, model: a.payload.model });
    const r = answers(a, requests.length); if (r instanceof Error) throw r; return r; }, { readKey: () => 'K-own', readExtra: id => 'K-' + id });
  const attempt = M.wrapAttempt(async a => request({ provider: 'surplus', url: 'native', apiKey: 'K-conf', kind: a.kind, payload: { model: a.spec.model, messages: a.messages } }),
    { settings: on.settings, hasExtraKey: id => keys.includes(id), hasSwapKey: () => false, readPlan: () => thePlan, note: () => {}, wait: async () => {} });
  const chain = first => M.withExtraKeyLegs([first], { has: on.has, settings: on.settings, pipeline: first === FLASH ? 'vision' : null });
  async function run(first, kind, messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:' } }] }]) {
    let last; for (const spec of chain(first)) { try { return { value: await attempt({ spec, kind, messages, opts: {} }), requests }; } catch (e) { last = e; if (e.code === 'aborted') throw e; } }
    throw Object.assign(last, { requests });
  }
  return { run, chain, requests };
}

test('only the first paid leg carries the plan, with the base of the chain', () => {
  const { chain } = harness(() => 'ok', null);
  const l = chain(LUNA), f = chain(FLASH);
  assert.deepStrictEqual(l.map(x => [x.surplusKey || 'native', x.surplusSmart]), [['ds1017', 'luna'], ['third', undefined], ['fourth', undefined], ['fifth', undefined], ['native', undefined]]);
  assert.strictEqual(f[0].surplusSmart, 'flash');
  assert.ok(f.slice(1).every(x => !x.surplusSmart));
});
test('the planned model is asked first, on its key, at its minimum discount', async () => {
  const h = harness(() => 'served', plan({ imageScorerCliProxy: [{ model: 'gpt-6-luna', key: 'fourth', min: 93 }] }));
  const r = await h.run(FLASH, 'imageScorerCliProxy');
  assert.strictEqual(r.value, 'served');
  assert.deepStrictEqual(r.requests, [{ url: 'https://api.surplusintelligence.ai/min93/v1/chat/completions', key: 'K-fourth', model: 'gpt-6-luna' }]);
});
test('misses go through the asks in order, then the old chain runs unchanged', async () => {
  const p = plan({ '*text': [{ model: 'gpt-6-luna', key: 'third', min: 98 }, { model: 'gpt-6-luna', key: 'fifth', min: 80 }] });
  const h = harness((a, n) => (n < 5 ? market() : 'late'), p);
  const r = await h.run(LUNA, 'titleMatcher');
  assert.strictEqual(r.value, 'late');
  assert.deepStrictEqual(r.requests.map(x => [x.model, x.key, x.url === 'native']), [['gpt-6-luna', 'K-third', false], ['gpt-6-luna', 'K-fifth', false],
    ['deepseek-v4.1-flash-1017', 'K-ds1017', true], ['gpt-6-luna', 'K-third', true], ['gpt-6-luna', 'K-fourth', true]]);
});
test('no plan, disabled, unknown vision step: the chain is asked exactly as without the router', async () => {
  for (const p of [null, plan({}), plan({ '*text': [{ model: 'gpt-6-luna', key: 'fifth', min: 80 }] })]) {
    const h = harness((a, n) => (n === 1 ? market() : 'x'), p);
    const r = await h.run(FLASH, 'overlayTargetLocator');
    assert.deepStrictEqual(r.requests.map(x => [x.model, x.key, x.url]), [['deepseek-v4.1-flash-1017', 'K-ds1017', 'native'], ['deepseek-v4.1-flash', 'K-third', 'native']]);
  }
});
test('reader: stale, future, disabled or broken files are no plan; a fresh one is', () => {
  const at = 1e12; let text = '';
  const mk = () => M.createRouterReader({ now: () => at, read: () => { if (text === null) throw new Error('gone'); return text; } });
  const val = o => { text = o === null ? null : typeof o === 'string' ? o : JSON.stringify(o); return mk()(); };
  assert.strictEqual(val(null), null); assert.strictEqual(val('{broken'), null);
  assert.strictEqual(val({ enabled: true, at: at - 61000, kinds: {} }), null);
  assert.strictEqual(val({ enabled: true, at: at + 61000, kinds: {} }), null);
  assert.strictEqual(val({ enabled: false, at, kinds: {} }), null);
  assert.ok(val({ enabled: true, at: at - 5000, kinds: {} }));
});
test('malformed asks are dropped, at most three are used', () => {
  const ok = { model: 'gpt-6-luna', key: 'fifth', min: 80 };
  assert.deepStrictEqual(M.smartAsks(plan({ k: [{ model: '../x', key: 'fifth', min: 80 }, { ...ok, key: 'sixth' }, { ...ok, min: 80.5 }] }), 'k', 'flash'), []);
  assert.strictEqual(M.smartAsks(plan({ k: [ok, ok, ok, ok] }), 'k', 'flash').length, 3);
  assert.deepStrictEqual(M.smartAsks(plan({ '*text': [ok] }), 'k', 'flash'), []);
});
test('an aborted call stops at once; a missing key is skipped without a request', async () => {
  const abort = harness(() => Object.assign(new Error('stop'), { code: 'aborted' }), plan({ '*text': [{ model: 'gpt-6-luna', key: 'fifth', min: 80 }] }));
  await assert.rejects(abort.run(LUNA, 'x'), { code: 'aborted' }); assert.strictEqual(abort.requests.length, 1);
  const none = harness(() => 'x', plan({ '*text': [{ model: 'gpt-6-luna', key: 'fourth', min: 80 }] }), { keys: ['ds1017', 'third', 'fifth'] });
  assert.strictEqual((await none.run(LUNA, 'x')).requests[0].model, 'deepseek-v4.1-flash-1017');
});
test('a bad answer (not a market miss) also moves on and is counted', async () => {
  const before = M.routerStats.handedOver;
  const h = harness((a, n) => (n === 1 ? Object.assign(new Error('bad'), { code: 'schema_validation_failed' }) : 'good'), plan({ '*text': [{ model: 'gpt-6-luna', key: 'fifth', min: 80 }] }));
  const r = await h.run(LUNA, 'y');
  assert.strictEqual(r.value, 'good'); assert.strictEqual(r.requests.length, 2); assert.strictEqual(M.routerStats.handedOver, before + 1);
});
test('stats are written at most every 15 s', () => {
  const w = []; const t = Date.now() + 1e7;
  M.noteAsk('a', 'm', 'ok', 5, t, (p, x) => w.push([p, JSON.parse(x)])); M.noteAsk('a', 'm', 'market', 5, t + 1000, (p, x) => w.push(x)); M.noteAsk('a', 'm', 'timeout', 5, t + 16000, (p, x) => w.push([p, JSON.parse(x)]));
  assert.strictEqual(w.length, 2); assert.deepStrictEqual(w[1][1].byAsk['a|m'], { ok: 1, market: 1, fail: 1, okMs: 5, errors: { timeout: 1 } });
});
test('v24b: other flash-first steps use the general flash plan, Luna chains never do', async () => {
  const p = plan({ '*flash': [{ model: 'deepseek-v4.1-flash', key: 'fifth', min: 82 }] });
  const r = await harness(() => 'x', p).run(FLASH, 'overlayTargetLocator');
  assert.deepStrictEqual(r.requests, [{ url: 'https://api.surplusintelligence.ai/min82/v1/chat/completions', key: 'K-fifth', model: 'deepseek-v4.1-flash' }]);
  assert.deepStrictEqual(M.smartAsks(p, 'titleMatcher', 'luna'), []);
});
test('v24c: free plain-Flash legs run before every paid leg; freeFirst false puts one back', () => {
  const ids = [...PAID, 'freepi', 'numesflash', 'tokenharbor', 'runcrate'], cfg = { enabled: true, retries: 0, minWaitSec: 0, maxWaitSec: 0, beforeSurplus: true };
  const build = (first, over = {}) => M.withExtraKeyLegs([first], { has: id => ids.includes(id), settings: id => ({ ...cfg, ...(over[id] || {}) }), pipeline: first === FLASH ? 'vision' : null });
  const luna = build(LUNA), names = l => l.map(x => x.surplusKey || 'native');
  assert.deepStrictEqual(names(luna), ['runcrate', 'numesflash', 'freepi', 'tokenharbor', 'ds1017', 'third', 'fourth', 'fifth', 'native']);
  assert.deepStrictEqual(luna.filter(x => x.surplusSmart).map(x => x.surplusKey), ['ds1017']);
  assert.deepStrictEqual(names(build(FLASH)), ['runcrate', 'freepi', 'tokenharbor', 'ds1017', 'third', 'fourth', 'fifth', 'native'], 'numes is text only');
  assert.deepStrictEqual(names(build(LUNA, { freepi: { freeFirst: false } })).slice(-2), ['freepi', 'native']);
});
