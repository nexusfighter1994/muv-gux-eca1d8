'use strict';
// node steps-parse-memo.test.cjs [module path]
const assert = require('node:assert');
const path = process.argv[2] || './steps-parse-memo.cjs';
const { wrapStepsParse, slimSteps } = require(require('node:path').resolve(path));

// The app's parser (aRa) and progress builder (sRa) as they are in the bundle (only the parts that read steps).
function aRa(e, t = {}) { try { return e ? JSON.parse(e) : t; } catch { return t; } }
const qne = ['intake', 'sourceIngest', 'script', 'chunking', 'tts', 'visualPlan', 'thumbnails'];
function view(parse, steps_json, stage) {
  const i = parse(steps_json, {});
  const a = stage === 'paused' ? (i.finalAssembly != null ? 'finalAssembly' : i.chunkRender != null ? 'chunkRender' : stage) : stage;
  const s = qne.filter(y => i?.[y]?.status === 'done').length;
  return JSON.stringify({ a, s, fa: i.finalAssembly != null, cr: i.chunkRender != null, cr2: i?.chunkRender != null });
}
let n = 0;
const big = 'x'.repeat(6000);
const mk = o => JSON.stringify(o);
const worlds = [];
for (let w = 0; w < 400; w++) {
  const o = {};
  for (const k of [...qne, 'chunkRender', 'finalAssembly']) {
    const r = (w * 7 + k.length * 13) % 6;
    if (r === 0) continue;                       // key missing
    if (r === 1) o[k] = null;                    // explicit null
    else if (r === 2) o[k] = { status: 'done', result: { text: big, n: w } };
    else if (r === 3) o[k] = { status: 'running', startedAt: '2026-12-02T18:00:00.000Z' };
    else if (r === 4) o[k] = { result: big };    // object without status
    else o[k] = 'odd';                           // primitive
  }
  worlds.push(mk(o));
}
worlds.push('', 'not json'.repeat(800), mk([1, 2, 3]).padEnd(5000, ' '), null, undefined);

const memo = wrapStepsParse(aRa, { readFile: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
for (const stage of ['chunkRender', 'paused', 'completed']) {
  for (const s of worlds) {
    const want = view(aRa, s, stage);
    assert.strictEqual(view(memo, s, stage), want, 'first call differs');
    // a fresh copy of the same text (new string object, as SQLite returns it) must hit and give the same view
    const copy = typeof s === 'string' ? (' ' + s).slice(1) : s;
    assert.strictEqual(view(memo, copy, stage), want, 'cached call differs');
    n += 2;
  }
}
assert.ok(memo.stats.hits > 0, 'no cache hits');
// same length, different content -> no false hit
const a = mk({ intake: { status: 'done', result: big } }), b = mk({ intake: { status: 'fail', result: big } });
assert.strictEqual(a.length, b.length);
assert.strictEqual(memo(a).intake.status, 'done');
assert.strictEqual(memo(b).intake.status, 'fail');
assert.strictEqual(memo(a).intake.status, 'done');
assert.ok(memo.stats.mismatches >= 2);
// kill switch via knob
let knob = '{"enabled": false}', t = 0;
const sw = wrapStepsParse(aRa, { readFile: () => knob, now: () => t, knobEveryMs: 10 });
const full = sw(a); assert.ok(full.intake.result, 'disabled must return the full parse');
knob = '{"enabled": true}'; t = 100;
assert.strictEqual(sw(a).intake.result, undefined, 'enabled must return the slim object');
// eviction bound
const ev = wrapStepsParse(aRa, { maxEntries: 3, readFile: () => '{}' });
for (let i = 0; i < 10; i++) ev(mk({ k: { status: 's', pad: 'y'.repeat(5000 + i) } }));
assert.ok(ev.size() <= 3 && ev.stats.evictions === 7, 'eviction');
// wrapping twice returns the same function
assert.strictEqual(wrapStepsParse(memo), memo);
assert.deepStrictEqual(slimSteps({ a: { status: 'done', x: 1 }, b: null, c: 'z' }), { a: { status: 'done' }, b: null, c: 'z' });
console.log(`ok ${n} view comparisons, hits ${memo.stats.hits}, parses ${memo.stats.parses}, bypass ${memo.stats.bypass}`);
