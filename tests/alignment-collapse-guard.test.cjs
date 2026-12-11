'use strict';
// node --test tests/alignment-collapse-guard.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../node/alignment-collapse-guard.cjs');

const chunks = n => Array.from({ length: n }, (_, i) => ({ chunk_number: i + 1, script_chunk: 'x'.repeat(400) }));
const on = () => ({ ...G.DEFAULTS });
const item = (n, s, e, interpolated) => ({ chunk_number: n, start_time: s, end_time: e, warnings: interpolated ? ['timing_interpolated'] : [] });
const proportional = ({ scriptChunks, durationSeconds }) => scriptChunks.map((c, i, a) =>
  ({ chunk_number: c.chunk_number, start_time: durationSeconds * i / a.length, end_time: durationSeconds * (i + 1) / a.length, warnings: [] }));

test('the 08.12. collapse (one wrong early anchor, then +0.01 s steps) is re-timed by text share', () => {
  // chunks 1-3 fine, chunk 4 "matched" at 2 s (wrong), the rest pushed +0.01 s each -> ~0.01 s chunks
  const bad = [item(1, 0, 10), item(2, 10, 20), item(3, 20, 2), item(4, 2, 2.01), ...Array.from({ length: 6 }, (_, k) => item(5 + k, 2.01 + k * 0.01, 2.02 + k * 0.01, true))];
  bad[9].end_time = 100;
  const guarded = G.wrapInterpolate(() => bad, proportional, { knob: on, log: () => {} });
  const out = guarded({ scriptChunks: chunks(10), durationSeconds: 100 });
  assert.equal(out.length, 10);
  for (const it of out) assert.ok(it.end_time - it.start_time > 9 && it.end_time - it.start_time < 11, `chunk ${it.chunk_number} ${it.end_time - it.start_time}`);
  assert.equal(out[0].start_time, 0);
  assert.equal(out[9].end_time, 100);
  assert.ok(out.slice(3).every(it => it.warnings.includes('timing_repaired_vf')));
  assert.equal(G.collapsedChunks(out, chunks(10), 100, G.DEFAULTS).length, 0);
});

test('a healthy alignment is returned unchanged (same object)', () => {
  const good = Array.from({ length: 10 }, (_, i) => item(i + 1, i * 10, (i + 1) * 10, i % 3 === 0));
  const guarded = G.wrapInterpolate(() => good, proportional, { knob: on, log: () => {} });
  assert.equal(guarded({ scriptChunks: chunks(10), durationSeconds: 100 }), good);
});

test('one chunk squeezed between two plausible anchors is repaired locally; good anchors elsewhere stay', () => {
  // real 2890360e pattern: chunk 4 got 0.1 s, chunk 5 the double length (its anchor sat right after chunk 4's start).
  // Other matched chunks carry real, uneven times (8, 13, 61, 80) that must survive.
  const res = [item(1, 0, 8), item(2, 8, 13), item(3, 13, 30), item(4, 30, 30.1), item(5, 30.1, 50), item(6, 50, 61),
    item(7, 61, 70), item(8, 70, 80), item(9, 80, 90), item(10, 90, 100)];
  const guarded = G.wrapInterpolate(() => res, proportional, { knob: on, log: () => {} });
  const out = guarded({ scriptChunks: chunks(10), durationSeconds: 100 });
  // the anchors at the squeezed chunk (4) and right after it (5) are dropped: chunks 3-5 share 13..50 s by text
  assert.deepEqual(out.slice(0, 2).map(it => [it.start_time, it.end_time]), [[0, 8], [8, 13]]);
  assert.deepEqual(out.slice(5).map(it => [it.start_time, it.end_time]), [[50, 61], [61, 70], [70, 80], [80, 90], [90, 100]]);
  for (const i of [2, 3, 4]) assert.ok(Math.abs(out[i].end_time - out[i].start_time - 37 / 3) < 0.01, String(out[i].end_time - out[i].start_time));
  assert.equal(G.collapsedChunks(out, chunks(10), 100, G.DEFAULTS).length, 0);
  assert.equal(G.stats.lastDetail.mode, 'anchors');
});

test('without usable anchors the voiceover is shared by text length (no chunk left empty)', () => {
  const res = Array.from({ length: 10 }, (_, i) => item(i + 1, i * 0.01, (i + 1) * 0.01, true));
  res[9].end_time = 100;
  const cs = chunks(10); cs[0] = { chunk_number: 1, script_chunk: 'x'.repeat(4000) };
  const guarded = G.wrapInterpolate(() => res, proportional, { knob: on, log: () => {} });
  const out = guarded({ scriptChunks: cs, durationSeconds: 100 });
  assert.ok(Math.abs(out[0].end_time - 100 * 4000 / 7600) < 0.01);
  assert.equal(G.collapsedChunks(out, cs, 100, G.DEFAULTS).length, 0);
});

test('knob enabled:false keeps the native result', () => {
  const bad = [item(1, 0, 0.01), item(2, 0.01, 100, true)];
  const guarded = G.wrapInterpolate(() => bad, proportional, { knob: () => ({ ...G.DEFAULTS, enabled: false }), log: () => {} });
  assert.equal(guarded({ scriptChunks: chunks(2), durationSeconds: 100 }), bad);
});

test('short chunks whose text is short are not flagged; real collapse is', () => {
  const cs = [{ chunk_number: 1, script_chunk: 'Hi.' }, { chunk_number: 2, script_chunk: 'x'.repeat(2000) }];
  assert.deepEqual(G.collapsedChunks([item(1, 0, 0.2), item(2, 0.2, 100)], cs, 100, G.DEFAULTS), []);
  assert.deepEqual(G.collapsedChunks([item(1, 0, 99.9), item(2, 99.9, 100)], cs, 100, G.DEFAULTS), [2]);
});

test('v1b: the normal aligner result gets the same local repair; inner partial calls stay untouched', () => {
  // 59a27e27 pattern: chunk 33 got 0.26 s, chunk 34 50.9 s (expected ~25 s each)
  const res = [item(1, 0, 22.47), item(2, 22.47, 22.73), item(3, 22.73, 73.63), item(4, 73.63, 100)];
  const cs = [368, 409, 413, 380].map((n, i) => ({ chunk_number: i + 1, script_chunk: 'x'.repeat(n) }));
  const aligned = G.wrapAlign(() => res, { knob: on, log: () => {} });
  const out = aligned({ words: [{ text: 'a', start: 0, end: 100 }], scriptChunks: cs, language: 'de' });
  assert.equal(G.collapsedChunks(out, cs, 100, G.DEFAULTS).length, 0);
  assert.ok(out[1].end_time - out[1].start_time > 15, String(out[1].end_time - out[1].start_time));
  assert.equal(out[3].start_time, 73.63);
  const partial = [item(1, 0, 0.1)];
  assert.equal(aligned({ words: [], scriptChunks: cs, throwIfUnmatched: false }), res, 'inner call returns native result');
  const healthy = [item(1, 0, 25), item(2, 25, 50), item(3, 50, 75), item(4, 75, 100)];
  assert.equal(G.wrapAlign(() => healthy, { knob: on, log: () => {} })({ words: [], scriptChunks: cs }), healthy);
  void partial;
});

test('risingAnchors keeps the longest rising run; a wrapper is never wrapped twice; errors fall back to the native result', () => {
  assert.deepEqual(G.risingAnchors([{ index: 1, time: 10 }, { index: 2, time: 3 }, { index: 3, time: 30 }, { index: 4, time: 40 }]).map(a => a.time), [10, 30, 40]);
  const native = () => [item(1, 0, 100)];
  const once = G.wrapInterpolate(native, proportional, { knob: on, log: () => {} });
  assert.equal(G.wrapInterpolate(once, proportional), once);
  const boom = G.wrapInterpolate(() => [item(1, 0, 0.01), item(2, 0.01, 100, true)], () => { throw new Error('x'); },
    { knob: () => ({ ...G.DEFAULTS, maxAnchorDrift: 0.02 }), log: () => {} });
  assert.equal(boom({ scriptChunks: chunks(2), durationSeconds: 100 }).length, 2);
});
