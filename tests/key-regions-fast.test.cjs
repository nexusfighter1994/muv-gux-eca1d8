'use strict';
// Equivalence test: fast key-region scan vs the bundle's own MVn (extracted from index.mjs), bit for bit.
// usage: node key-regions-fast.test.cjs <png list> [max images]
const fs = require('fs');
const assert = require('assert');
const path = require('path');
const bench = require(process.env.VF_MVNBENCH || '/tmp/mvnbench.cjs');
const { createFastKeyRegions, within } = require(process.env.VF_KRF_MODULE || path.join(__dirname, '..', 'node', 'key-regions-fast.cjs'));
const { createRequire } = require('module');
const sharp = createRequire('/app/server/dist/index.mjs')('sharp');
const consts = { lae: 16, xW: 240, RVn: 28, SKa: 105, kKa: 180, TKa: 48 };

// 1) within() vs the original Math.hypot decision at both thresholds, every channel difference -255..255
let boundary = 0;
for (const T of [consts.RVn, consts.SKa]) {
  const T2 = T * T;
  for (let a = -255; a < 256; a++) for (let b = -255; b < 256; b++) {
    const ab = a * a + b * b; if (ab > T2) continue;
    for (let c = -255; c < 256; c++) {
      if ((Math.hypot(a, b, c) <= T) !== within(a, b, c, T, T2)) throw new Error(`within mismatch ${a},${b},${c} at ${T}`);
      if (ab + c * c === T2) boundary++;
    }
  }
}
console.log('ok within() == Math.hypot decision, all triples near both thresholds; exact-boundary triples', boundary);

(async () => {
  const files = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).slice(0, Number(process.argv[3] || 30));
  const keys = [[255, 255, 255], [245, 245, 245], [230, 232, 228], [200, 200, 200], [190, 195, 185], [180, 180, 180], [0, 255, 0], [128, 128, 128]];
  const fast = createFastKeyRegions({ original: bench.MVn, CKa: bench.CKa, consts });
  let n = 0, tOrig = 0, tFast = 0, nonzero = 0;
  for (const f of files) {
    const { data, info } = await sharp(f).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (const key of keys) {
      const args = { data, width: info.width, height: info.height, channels: info.channels, key };
      let t0 = performance.now();
      const a = bench.MVn({ ...args, includeMask: true });
      tOrig += performance.now() - t0; t0 = performance.now();
      const b = fast({ ...args, includeMask: true });
      tFast += performance.now() - t0;
      assert.strictEqual(b.count, a.count, `count ${f} ${key}`);
      assert.strictEqual(b.pixels, a.pixels, `pixels ${f} ${key}`);
      assert.strictEqual(b.fraction, a.fraction, `fraction ${f} ${key}`);
      assert.ok(Buffer.from(a.mask).equals(Buffer.from(b.mask)), `mask ${f} ${key}`);
      // memo path: mask-less call then mask call on the same buffer (quality check then cleanup)
      const a0 = bench.MVn({ ...args });
      const b0 = fast({ ...args });
      assert.deepStrictEqual(b0, a0, `no-mask result ${f} ${key}`);
      const hits = fast.stats.memoHits;
      const b1 = fast({ ...args, includeMask: true });
      assert.strictEqual(fast.stats.memoHits, hits + (a0.mask === null && (key[0] + key[1] + key[2]) / 3 >= 180 && Math.max(...key) - Math.min(...key) < 80 ? 1 : 0), 'memo hit');
      assert.ok(Buffer.from(b1.mask).equals(Buffer.from(a.mask)), `memo mask ${f} ${key}`);
      await new Promise(r => setImmediate(r)); // memo cleared
      if (a.count) nonzero++;
      n++;
    }
  }
  // the memo never survives into a later tick
  const { data, info } = await sharp(files[0]).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const args = { data, width: info.width, height: info.height, channels: info.channels, key: [255, 255, 255] };
  fast(args); await Promise.resolve(); await new Promise(r => setImmediate(r));
  const h = fast.stats.memoHits; fast({ ...args, includeMask: true });
  assert.strictEqual(fast.stats.memoHits, h, 'memo expired');
  // lazy constants (installed hook passes a getter) and a mismatch -> original
  const lazy = createFastKeyRegions({ original: bench.MVn, CKa: bench.CKa, consts: () => ({ ...consts }) });
  const ra = bench.MVn({ ...args, includeMask: true }), rb = lazy({ ...args, includeMask: true });
  assert.ok(rb.count === ra.count && Buffer.from(ra.mask).equals(Buffer.from(rb.mask)), 'lazy consts');
  assert.strictEqual(lazy.stats.fast, 1);
  const bad = createFastKeyRegions({ original: bench.MVn, CKa: bench.CKa, consts: () => ({ ...consts, RVn: 30 }) });
  const rc = bad({ ...args, includeMask: true });
  assert.ok(rc.count === ra.count && bad.stats.fast === 0 && bad.stats.fallback === 1 && /mismatch:RVn/.test(bad.stats.constState), 'mismatch falls back');
  const early = createFastKeyRegions({ original: bench.MVn, CKa: bench.CKa, consts: () => undefined });
  early({ ...args, includeMask: true });
  assert.strictEqual(early.stats.fallback, 1, 'unset consts fall back');
  console.log(`ok key-regions-fast: ${n} image x key cases identical (${nonzero} with regions); original ${tOrig.toFixed(0)} ms, fast ${tFast.toFixed(0)} ms`, JSON.stringify(fast.stats));
})().catch(e => { console.error('FAIL', e && e.message || e); process.exit(1); });
