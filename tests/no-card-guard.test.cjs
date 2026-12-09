'use strict';
// Run: node --test no-card-guard.test.cjs   (VF_NO_CARD=<path to no-card-guard.cjs>, default ../node/ or same dir)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const here = name => [process.env.VF_NO_CARD, path.join(__dirname, '..', 'node', name), path.join(__dirname, name)].find(p => p && fs.existsSync(p));
const G = require(here('no-card-guard.cjs'));

const cfg = over => () => ({ enabled: true, rounds: 3, delaysSec: [30, 90], pauseWaitSec: 600, ...over });
// Virtual clock: sleep only advances the time, so the tests run instantly.
function clock(start = Date.parse('2026-11-30T05:00:00Z')) {
  let t = start; const slept = [];
  return { now: () => t, sleep: async ms => { slept.push(ms); t += ms; }, slept, total: () => slept.reduce((a, b) => a + b, 0) };
}
const JOB = '4b2817f8-ba71-4194-9556-1e5667b08d0b';
const args = (type = 'b_roll_image', extra = {}) => ({ jobId: JOB, chunkNumber: 12, segment: { segment_id: 3, type }, ...extra });
const ok = (finalType = 'b_roll_image') => ({ status: 'succeeded', outputPath: '/x.mp4', finalType });
const failed = (steps = [['b_roll_image', 'every image search failed'], ['custom_animation', 'paid fallback budget is used up'], ['b_roll_video', 'No suitable b-roll video found']]) =>
  ({ status: 'failed', error: steps[steps.length - 1][1], attempts: steps.map(([type, error]) => ({ type, outcome: 'failed', error })) });
const card = () => ({ status: 'succeeded', outputPath: '/card.mp4', finalType: 'safe_visual' });
class Paused extends Error { constructor() { super('paused'); this.name = 'PipelinePausedError'; } }
const sequence = results => { const calls = []; const fn = async function (a) { calls.push([this, a]); const r = results[Math.min(calls.length - 1, results.length - 1)]; if (r instanceof Error) throw r; return r; }; fn.calls = calls; return fn; };
const quiet = { log: () => {}, record: () => {} };

test('a successful dispatch passes through untouched, with this and arguments', async () => {
  const c = clock(), self = { tag: 1 }, original = sequence([ok()]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg() });
  const a = args();
  assert.deepEqual(await w.call(self, a), ok());
  assert.equal(original.calls.length, 1);
  assert.equal(original.calls[0][0], self); assert.equal(original.calls[0][1], a);
  assert.equal(c.slept.length, 0);
  assert.equal(w.stats.emptyRounds, 0);
});

test('a fallback that is a real visual counts as found', async () => {
  const original = sequence([ok('b_roll_video')]);
  const w = G.wrapDispatch(original, { ...clock(), ...quiet, read: cfg() });
  assert.equal((await w(args('custom_animation'))).finalType, 'b_roll_video');
  assert.equal(original.calls.length, 1);
});

test('nothing found in round one, a visual in round two: the second answer is returned', async () => {
  const c = clock(), original = sequence([failed(), ok('custom_animation')]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg() });
  assert.deepEqual(await w(args()), ok('custom_animation'));
  assert.equal(original.calls.length, 2);
  assert.equal(c.total(), 30000);
  assert.deepEqual([w.stats.emptyRounds, w.stats.rescued, w.stats.holds], [1, 1, 0]);
});

test('a card for a segment planned as something else counts as nothing found', async () => {
  const c = clock(), original = sequence([card(), card(), ok('b_roll_image')]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg() });
  assert.equal((await w(args())).finalType, 'b_roll_image');
  assert.equal(original.calls.length, 3);
  assert.equal(c.total(), 30000 + 90000);
});

test('three empty rounds: the video is paused through the app and no card is handed back', async () => {
  const c = clock(), original = sequence([failed()]);
  const pauses = [], records = [], lines = [];
  let pausedAt = null;
  const a = args('b_roll_image', { checkAbort: () => { if (pausedAt !== null) throw new Paused(); } });
  const w = G.wrapDispatch(original, { ...c, read: cfg(), log: m => lines.push(m), record: e => records.push(e),
    pauseJob: async (jobId, reason) => { pauses.push([jobId, reason]); pausedAt = c.now(); return true; } });
  await assert.rejects(() => w(a), error => error instanceof Paused);
  assert.equal(original.calls.length, 3);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0][0], JOB);
  assert.match(pauses[0][1], /paused instead of showing a text card/);
  assert.equal(records.length, 1);
  assert.equal(records[0].paused, true);
  assert.deepEqual([records[0].job, records[0].chunk, records[0].segment, records[0].planned, records[0].rounds], [JOB, 12, 3, 'b_roll_image', 3]);
  assert.equal(records[0].steps.length, 3);
  assert.match(records[0].steps[0], /^b_roll_image: every image search failed/);
  assert.deepEqual([w.stats.holds, w.stats.pauseRequested, w.stats.pauseFailed], [1, 1, 0]);
  assert.ok(lines.some(l => /round 1\/3 found no visual/.test(l)) && lines.some(l => /round 2\/3/.test(l)) && lines.some(l => /The video is paused/.test(l)));
});

test('the pause does not arrive: the run is stopped with a hold error, still without a card', async () => {
  const c = clock(), original = sequence([card()]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg({ pauseWaitSec: 10 }), pauseJob: async () => false });
  await assert.rejects(() => w(args('custom_animation')), error =>
    error.name === 'VfNoVisualHoldError' && error.code === 'vf_no_visual_hold' && error.pauseRun === true && error.noRetry === true && /custom_animation/.test(error.message));
  assert.equal(w.stats.pauseFailed, 1);
  assert.equal(c.total(), 30000 + 90000 + 10000);
});

test('a throwing pause action is survived the same way', async () => {
  const records = [];
  const w = G.wrapDispatch(sequence([failed()]), { ...clock(), log: () => {}, record: e => records.push(e), read: cfg({ pauseWaitSec: 0 }),
    pauseJob: async () => { throw new Error('handler not found'); } });
  await assert.rejects(() => w(args()), error => error.code === 'vf_no_visual_hold');
  assert.equal(records[0].paused, false);
  assert.equal(records[0].pauseError, 'handler not found');
});

test('several segments of one video reach the hold: the app is asked once', async () => {
  const c = clock(); let asked = 0, paused = false;
  const w = G.wrapDispatch(sequence([failed()]), { ...c, ...quiet, read: cfg({ rounds: 1 }), pauseJob: async () => { asked++; paused = true; return true; } });
  const make = n => ({ jobId: JOB, chunkNumber: n, segment: { segment_id: 1, type: 'b_roll_image' }, checkAbort: () => { if (paused) throw new Paused(); } });
  const results = await Promise.allSettled([w(make(1)), w(make(2)), w(make(3))]);
  assert.ok(results.every(r => r.status === 'rejected' && r.reason instanceof Paused));
  assert.equal(asked, 1);
  assert.equal(w.stats.holds, 3);
});

test('avatar scenes, promos, canvas beats and planned cards pass through, whatever comes back', async () => {
  for (const type of ['safe_visual', 'ebook_promo', 'canvas_beat', 'main_talking_head', 'reaction_cam', 'split_screen']) {
    for (const result of [card(), failed()]) {
      const original = sequence([result]);
      const w = G.wrapDispatch(original, { ...clock(), ...quiet, read: cfg(), pauseJob: async () => { throw new Error('must not be called'); } });
      assert.equal(await w(args(type)), result, type);
      assert.equal(original.calls.length, 1);
    }
  }
});

test('switched off, everything passes through', async () => {
  const original = sequence([card()]);
  const w = G.wrapDispatch(original, { ...clock(), ...quiet, read: cfg({ enabled: false }) });
  assert.deepEqual(await w(args()), card());
  assert.equal(original.calls.length, 1);
});

test('a job that was aborted is not retried and not paused', async () => {
  const c = clock(), original = sequence([failed()]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg(), isAborted: id => id === JOB, pauseJob: async () => { throw new Error('must not be called'); } });
  assert.equal((await w(args())).status, 'failed');
  assert.equal(original.calls.length, 1);
  assert.equal(c.slept.length, 0);
});

test('the pipeline stopping the video between two rounds is passed on at once', async () => {
  const c = clock(), original = sequence([failed()]);
  let checks = 0;
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg(), pauseJob: async () => { throw new Error('must not be called'); } });
  await assert.rejects(() => w(args('b_roll_image', { checkAbort: () => { if (++checks > 3) throw new Paused(); } })), error => error instanceof Paused);
  assert.equal(original.calls.length, 1);
  assert.equal(c.total(), 6000);
});

test('an error thrown by the dispatcher itself is not swallowed', async () => {
  const boom = Object.assign(new Error('provider prerequisite'), { pauseRun: true });
  const original = sequence([boom]);
  const w = G.wrapDispatch(original, { ...clock(), ...quiet, read: cfg() });
  await assert.rejects(() => w(args()), error => error === boom);
  assert.equal(original.calls.length, 1);
});

test('rounds and pauses between them come from the knob; the last pause repeats', async () => {
  const c = clock(), original = sequence([failed(), failed(), failed(), failed(), ok()]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: cfg({ rounds: 5, delaysSec: [10, 20] }) });
  assert.equal((await w(args())).status, 'succeeded');
  assert.equal(original.calls.length, 5);
  assert.equal(c.total(), 10000 + 20000 + 20000 + 20000);
});

test('one round means: no second try, straight to the hold', async () => {
  const original = sequence([failed()]); let asked = 0;
  const w = G.wrapDispatch(original, { ...clock(), ...quiet, read: cfg({ rounds: 1, pauseWaitSec: 0 }), pauseJob: async () => { asked++; return true; } });
  await assert.rejects(() => w(args()), error => error.code === 'vf_no_visual_hold');
  assert.equal(original.calls.length, 1); assert.equal(asked, 1);
});

test('a broken knob reader falls back to the defaults', async () => {
  const c = clock(), original = sequence([failed(), ok()]);
  const w = G.wrapDispatch(original, { ...c, ...quiet, read: () => { throw new Error('disk'); } });
  assert.equal((await w(args())).status, 'succeeded');
  assert.equal(c.total(), 30000);
});

test('wrapping twice gives the same function back, and the marks for the outer wrappers are kept', () => {
  const inner = Object.assign(async () => ok(), { __vfAuthRetry: true });
  const w = G.wrapDispatch(inner, { ...quiet });
  assert.equal(G.wrapDispatch(w, { ...quiet }), w);
  assert.equal(w.__vfNoCard, true); assert.equal(w.__vfAuthRetry, true); assert.equal(w.__vfOriginal, inner);
  assert.throws(() => G.wrapDispatch(null), TypeError);
});

test('nothingFound: failed, or a card that was not planned; everything else is a result', () => {
  assert.equal(G.nothingFound(failed(), 'b_roll_image'), true);
  assert.equal(G.nothingFound(card(), 'b_roll_image'), true);
  assert.equal(G.nothingFound(card(), 'safe_visual'), false);
  assert.equal(G.nothingFound(ok('infographic_2d'), 'b_roll_image'), false);
  assert.equal(G.nothingFound({ status: 'succeeded' }, 'b_roll_image'), false);
  for (const value of [null, undefined, 'x', 3]) assert.equal(G.nothingFound(value, 'b_roll_image'), false);
});

test('failedSteps: one short line per failed step, or the error text when there are no steps', () => {
  assert.deepEqual(G.failedSteps(failed([['b_roll_image', 'a\n  b'], ['b_roll_video', 'x'.repeat(300)]])), ['b_roll_image: a b', 'b_roll_video: ' + 'x'.repeat(110)]);
  assert.deepEqual(G.failedSteps({ status: 'failed', error: 'plain' }), ['plain']);
  assert.deepEqual(G.failedSteps({ attempts: [{ type: 'b_roll_image', outcome: 'succeeded' }] }), []);
  assert.deepEqual(G.failedSteps(null), []);
});

test('the knob file: defaults for missing, broken or out-of-range values', () => {
  const read = text => G.readConfig('/x', () => text);
  assert.deepEqual(G.readConfig('/x', () => { throw new Error('ENOENT'); }), { enabled: true, rounds: 3, delaysSec: [30, 90], pauseWaitSec: 600 });
  assert.deepEqual(read('not json'), { enabled: true, rounds: 3, delaysSec: [30, 90], pauseWaitSec: 600 });
  assert.deepEqual(read('[1]'), { enabled: true, rounds: 3, delaysSec: [30, 90], pauseWaitSec: 600 });
  assert.deepEqual(read('{"enabled": false, "rounds": 5, "delaysSec": [5, 10, 15], "pauseWaitSec": 60}'), { enabled: false, rounds: 5, delaysSec: [5, 10, 15], pauseWaitSec: 60 });
  assert.deepEqual(read('{"rounds": 0, "delaysSec": [], "pauseWaitSec": -1}'), { enabled: true, rounds: 3, delaysSec: [30, 90], pauseWaitSec: 600 });
  assert.deepEqual(read('{"rounds": 2.5, "delaysSec": ["a", -1, 99999, 7]}').delaysSec, [7]);
  assert.equal(read('{"rounds": 11}').rounds, 3);
});
