'use strict';
// v11/v12 (2026-12-02): OpenRouter attempts of the image-check steps run on Surplus instead: a chain of better models
// (1017, GLM, DeepSeek flash) across the keys (own key "sixth" first), round after round until one succeeds.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../node/surplus-model-keys.cjs');

const orSpec = { provider: 'openrouter', id: 'openrouter', model: 'google/gemini-3-flash-preview', effort: 'low' };
const img = [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }];
const vid = [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'video_url', video_url: { url: 'https://example.invalid/v.mp4' } }] }];
const http = status => Object.assign(Error('HTTP ' + status), { detail: { status } });
const miss = () => Object.assign(Error('HTTP 404'), { detail: { status: 404, body: '{"error":"minimum_discount_not_met"}' } });

// settings(id): the swap knob for "sixth", plain retry knobs for the other keys
function settingsFor(swapOver = {}, keyOver = {}) {
  return id => (id === M.SWAP.id ? { ...M.SWAP_DEFAULTS, untilSec: 0, roundWaitSec: 0, ...swapOver }
    : { ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 0.5, maxWaitSec: 1, ...(keyOver[id] || {}) });
}
function harness(outcomes, { swap = {}, keys = {}, own = true, others = [], now = Date.now } = {}) {
  const calls = [], waits = [];
  const attempt = M.wrapAttempt(async args => {
    calls.push({ provider: args.spec.provider, model: args.spec.model, key: M.keyScope.getStore()?.surplusKey || null, effort: args.spec.effort });
    const o = outcomes.shift();
    if (o instanceof Error) throw o;
    return o;
  }, { settings: settingsFor(swap, keys), wait: async ms => { waits.push(ms); }, random: () => 0.5, now,
    hasSwapKey: () => own, hasExtraKey: id => others.includes(id) });
  return { attempt, calls, waits };
}
const leg = c => `${c.model}@${c.key}`;

test('knob defaults and validation', () => {
  const d = M.readSwapKnob('x', () => { throw Error('ENOENT'); });
  assert.deepEqual([...d.models], ['deepseek-v4.1-flash-1017', 'glm-5.3-flash', 'deepseek-v4.1-flash']);
  assert.deepEqual([...d.keys], ['sixth', 'fifth', 'fourth', 'ds1017', 'third']);
  assert.deepEqual([...d.kinds], ['thumbnailValidator', 'thumbnailBlueprintAnalyzer', 'assetPartLocator']);
  assert.equal(d.untilSec, 600);
  assert.equal(d.roundWaitSec, 5);
  assert.equal(d.retries, 3);
  assert.ok(!d.models.some(m => /gemini/.test(m)), 'no Gemini (owner 05:20Z)');
  const k = M.readSwapKnob('x', () => '{"enabled":false,"models":["glm-5.3-flash"],"keys":["fifth"],"untilSec":30,"roundWaitSec":1,"kinds":"*"}');
  assert.equal(k.enabled, false);
  assert.deepEqual([...k.models], ['glm-5.3-flash']);
  assert.deepEqual([...k.keys], ['fifth']);
  assert.equal(k.untilSec, 30);
  assert.equal(k.kinds, '*');
  const bad = M.readSwapKnob('x', () => '{"models":["bad model!"],"keys":["../x"],"untilSec":99999,"kinds":[1]}');
  assert.deepEqual([...bad.models], [...M.SWAP_MODELS]);
  assert.deepEqual([...bad.keys], [...M.SWAP_KEYS]);
  assert.equal(bad.untilSec, 600);
});

test('best model first on the own key, same effort', async () => {
  const h = harness(['ok'], { others: ['fifth'] });
  assert.equal(await h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), 'ok');
  assert.deepEqual(h.calls, [{ provider: 'surplus', model: 'deepseek-v4.1-flash-1017', key: 'sixth', effort: 'low' }]);
});

test('legs in order: model first, then key; a market miss moves on at once', async () => {
  const h = harness([miss(), miss(), 'third-leg'], { swap: { models: ['m1', 'm2'], keys: ['sixth', 'fifth'], untilSec: 60 }, others: ['fifth'] });
  assert.equal(await h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailBlueprintAnalyzer' }), 'third-leg');
  assert.deepEqual(h.calls.map(leg), ['m1@sixth', 'm1@fifth', 'm2@sixth']);
});

test('without the own key file the other keys carry it; keys switched off are skipped', async () => {
  const h = harness(['ok'], { own: false, others: ['fifth', 'fourth'], keys: { fifth: { enabled: false } } });
  await h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'assetPartLocator' });
  assert.deepEqual(h.calls.map(leg), ['deepseek-v4.1-flash-1017@fourth']);
});

test('each leg keeps its retries; untilSec 0 = one leg, then a neutral hand-over; OpenRouter is never called', async () => {
  const h = harness([http(500), http(502), http(500), http(500), 'never'], { others: ['fifth'] });
  await assert.rejects(h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }),
    e => e.code === 'surplus_swap_exhausted' && e.noRetry === true && e.detail === undefined && e.provider === 'surplus');
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.every(c => c.provider === 'surplus' && leg(c) === 'deepseek-v4.1-flash-1017@sixth'));
  assert.deepEqual(h.waits, [750, 750, 750]);
});

test('rounds repeat until a leg succeeds (bounded by untilSec)', async () => {
  let t = 0;
  // own model names per test: marketDry is module state shared by all tests
  const h = harness([http(500), http(500), 'round-two'], { swap: { models: ['r1'], keys: ['sixth', 'fifth'], untilSec: 100, roundWaitSec: 5, retries: 0 },
    keys: { fifth: { retries: 0 } }, others: ['fifth'], now: () => (t += 1000) });
  assert.equal(await h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), 'round-two');
  assert.deepEqual(h.calls.map(leg), ['r1@sixth', 'r1@fifth', 'r1@sixth']);
  assert.ok(h.waits.includes(5000), 'round wait');
});

test('gives up after untilSec with the neutral hand-over', async () => {
  let t = 0;
  const outcomes = Array.from({ length: 50 }, () => http(500));
  const h = harness(outcomes, { swap: { models: ['g1'], keys: ['sixth'], untilSec: 10, roundWaitSec: 1, retries: 0 }, now: () => (t += 3000) });
  await assert.rejects(h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), { code: 'surplus_swap_exhausted' });
  assert.ok(h.calls.length >= 1 && h.calls.length < 10);
});

test('v15c: a market miss is not remembered - the next call asks the same key+model again', async () => {
  const h = harness([miss()], { swap: { models: ['mm-test'], keys: ['sixth'] } });
  await assert.rejects(h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), { code: 'surplus_swap_exhausted' });
  assert.equal(h.calls.length, 1, 'no retries on a market miss');
  const again = harness(['served'], { swap: { models: ['mm-test'], keys: ['sixth'] } });
  assert.equal(await again.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), 'served');
  assert.equal(again.calls.length, 1, 'asked again at once, no skip');
});

test('not swapped: other step, video input, no key at all, switched off, non-OpenRouter leg', async () => {
  const cases = [
    [{ spec: orSpec, messages: img, opts: {}, kind: 'titleMatcher' }, {}],
    [{ spec: orSpec, messages: vid, opts: {}, kind: 'thumbnailValidator' }, {}],
    [{ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }, { own: false, others: [] }],
    [{ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }, { swap: { enabled: false } }],
    [{ spec: { provider: 'cli-proxy', id: 'cliProxy', model: 'gpt-6-luna' }, messages: img, opts: {}, kind: 'assetPartLocator' }, {}],
  ];
  for (const [args, opts] of cases) {
    const h = harness(['ok'], opts);
    assert.equal(await h.attempt(args), 'ok');
    assert.deepEqual(h.calls, [{ provider: args.spec.provider, model: args.spec.model, key: null, effort: args.spec.effort }]);
  }
});

test('kinds "*" swaps every step, still never a video request', async () => {
  const h = harness(['ok', 'ok'], { swap: { kinds: '*' } });
  await h.attempt({ spec: orSpec, messages: img, opts: {}, kind: 'titleMatcher' });
  await h.attempt({ spec: orSpec, messages: vid, opts: {}, kind: 'titleMatcher' });
  assert.deepEqual(h.calls.map(c => c.provider), ['surplus', 'openrouter']);
});

test('requests inside the sixth scope use the sixth key; without a key file they fail fast and neutral', async () => {
  const seen = [];
  const req = M.wrapSurplusRequest(async args => { seen.push(args.apiKey); return 'ok'; },
    { readKey: () => null, readExtra: id => (id === 'sixth' ? 'inf_sixthkey0000000000000000' : null) });
  await M.keyScope.run({ surplusKey: 'sixth' }, () => req({ provider: 'surplus', apiKey: 'inf_configured000000000', payload: { model: 'deepseek-v4.1-flash-1017' } }));
  assert.deepEqual(seen, ['inf_sixthkey0000000000000000']);
  const none = M.wrapSurplusRequest(async () => 'x', { readKey: () => null, readExtra: () => null });
  await assert.rejects(M.keyScope.run({ surplusKey: 'sixth' }, () => none({ provider: 'surplus', payload: { model: 'glm-5.3-flash' } })), { code: 'surplus_sixth_key_missing' });
});

test('the sixth key is never put in front of Surplus chains', () => {
  const deep = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash', effort: 'high' };
  const out = M.withConfiguredKeyRound([deep, { provider: 'cli-proxy' }], { hasKey: () => false, has: () => true,
    settings: () => ({ ...M.EXTRA_DEFAULTS, vision: true }), pipeline: 'vision' });
  assert.ok(!out.some(l => l.surplusKey === 'sixth'));
  assert.ok(M.EXTRA_KEYS.every(k => k.id !== 'sixth'));
});

test('v12b: HTTP 413 is not retried; images are shrunk once and the chain starts over', async () => {
  const big = () => Object.assign(Error('HTTP 413'), { code: 'http_413', detail: { status: 413 } });
  const calls = [];
  const outcomes = [big(), 'after-shrink'];
  const attempt = M.wrapAttempt(async args => {
    calls.push(`${args.spec.model}@${M.keyScope.getStore()?.surplusKey} ${args.messages[0].content[1].image_url.url.slice(0, 15)}`);
    const o = outcomes.shift(); if (o instanceof Error) throw o; return o;
  }, { settings: settingsFor({ models: ['s1', 's2'], keys: ['sixth', 'fifth'], untilSec: 60 }), wait: async () => {}, random: () => 0.5,
    hasSwapKey: () => true, hasExtraKey: id => id === 'fifth',
    shrinkImages: async msgs => msgs.map((m, i) => (i === 0 ? { ...m, content: [m.content[0], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,SMALL' } }] } : m)) });
  assert.equal(await attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), 'after-shrink');
  assert.deepEqual(calls, ['s1@sixth data:image/png;', 's1@sixth data:image/jpeg']);
});

test('v12b: still too large after shrinking (or no shrink possible) hands over at once', async () => {
  const big = () => Object.assign(Error('HTTP 413'), { code: 'http_413', detail: { status: 413 } });
  let n = 0;
  const attempt = M.wrapAttempt(async () => { n++; throw big(); },
    { settings: settingsFor({ models: ['t1', 't2'], keys: ['sixth', 'fifth'], untilSec: 600 }), wait: async () => {}, random: () => 0.5,
      hasSwapKey: () => true, hasExtraKey: id => id === 'fifth', shrinkImages: async msgs => msgs.map(m => ({ ...m })) });
  await assert.rejects(attempt({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), { code: 'surplus_swap_exhausted' });
  assert.equal(n, 2, 'one try before and one after shrinking, no retries, no other legs');
  let m = 0;
  const noShrink = M.wrapAttempt(async () => { m++; throw big(); },
    { settings: settingsFor({ models: ['u1'], keys: ['sixth'], untilSec: 600 }), wait: async () => {}, random: () => 0.5,
      hasSwapKey: () => true, hasExtraKey: () => false, shrinkImages: async () => null });
  await assert.rejects(noShrink({ spec: orSpec, messages: img, opts: {}, kind: 'thumbnailValidator' }), { code: 'surplus_swap_exhausted' });
  assert.equal(m, 1);
  assert.equal(M.isTooLarge({ code: 'http_413' }), true);
  assert.equal(M.isTooLarge({ detail: { status: 500 } }), false);
});

test('video detection', () => {
  assert.equal(M.hasVideoInput(img), false);
  assert.equal(M.hasVideoInput(vid), true);
  assert.equal(M.hasVideoInput([{ role: 'user', content: [{ type: 'file', file: { mime_type: 'video/mp4' } }] }]), true);
  assert.equal(M.hasVideoInput(undefined), false);
});
