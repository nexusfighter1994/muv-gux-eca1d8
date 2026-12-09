'use strict';
const assert = require('assert');
const path = require('path');
const { wrapDrain } = require(process.env.VF_DT_MODULE || path.join(__dirname, '..', 'node', 'drain-throttle.cjs'));

(async () => {
  let clock = 1000;
  const waiters = { big: 3000, small: 10 };
  const calls = [];
  const redrains = [];
  const orig = async (lane) => { calls.push([lane, clock]); };
  let w = wrapDrain(orig, { waiters: (l) => waiters[l], redrain: (l) => { redrains.push([l, clock]); return w(l); }, now: () => clock, knobFile: null });

  // small lane: always original
  for (let i = 0; i < 5; i++) await w('small');
  assert.strictEqual(calls.filter(c => c[0] === 'small').length, 5);

  // big lane: first call runs, calls within the gap are skipped, one timer
  await w('big'); clock += 100; await w('big'); clock += 100; await w('big');
  assert.strictEqual(calls.filter(c => c[0] === 'big').length, 1, 'only one run inside the gap');
  assert.strictEqual(w.stats.skipped, 2);
  assert.strictEqual(w.lanes().big.timer, true, 'one redrain scheduled');
  // after the gap the next call runs again
  clock += 900; await w('big');
  assert.strictEqual(calls.filter(c => c[0] === 'big').length, 2);

  // real timer: redrain fires and runs the original
  let real = 0;
  const orig2 = async () => { real++; };
  let w2 = wrapDrain(orig2, { waiters: () => 5000, redrain: (l) => w2(l), knobFile: null, config: { minGapMs: 50 } });
  await w2('ffmpeg'); await w2('ffmpeg'); await w2('ffmpeg');
  assert.strictEqual(real, 1);
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(real, 2, 'redrain ran after the gap');
  assert.strictEqual(w2.stats.timerRuns, 1);

  // disabled: always original
  let d = 0;
  const w3 = wrapDrain(async () => { d++; }, { waiters: () => 5000, redrain: () => {}, knobFile: null, config: { enabled: false } });
  await w3('x'); await w3('x'); await w3('x');
  assert.strictEqual(d, 3);

  // no redrain function: never skip
  let e = 0;
  const w4 = wrapDrain(async () => { e++; }, { waiters: () => 5000, knobFile: null });
  await w4('x'); await w4('x');
  assert.strictEqual(e, 2);

  // double wrap returns the same function; this binding passes through
  assert.strictEqual(wrapDrain(w4), w4);
  let self = null;
  const w5 = wrapDrain(function () { self = this; return Promise.resolve(); }, { waiters: () => 1, knobFile: null });
  const ctx = {}; await w5.call(ctx, 'y');
  assert.strictEqual(self, ctx);

  // knob file
  const fs = require('fs'); const os = require('os');
  const kf = path.join(os.tmpdir(), 'vf-dt-test-' + process.pid + '.json');
  fs.writeFileSync(kf, JSON.stringify({ enabled: false }));
  let k = 0;
  const w6 = wrapDrain(async () => { k++; }, { waiters: () => 5000, redrain: () => {}, knobFile: kf });
  await w6('x'); await w6('x');
  assert.strictEqual(k, 2, 'knob disables');
  fs.unlinkSync(kf);
  console.log('ok drain-throttle tests', JSON.stringify(w.stats));
})().catch(e => { console.error('FAIL', e); process.exit(1); });
