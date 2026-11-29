'use strict';
const assert = require('node:assert/strict');
const { install, enhanceArray, MARK } = require('./vf-waiters-fast.cjs');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

test('array-identity-and-enumerability', () => {
  const a = [{ id: 1 }, { id: 2 }];
  enhanceArray(a);
  assert.equal(Array.isArray(a), true);
  assert.deepEqual(Object.keys(a), ['0', '1']);
  assert.equal(JSON.stringify(a), '[{"id":1},{"id":2}]');
});

test('push-pop-shift-unshift-splice-sort-reverse', () => {
  const w1 = { id: 1 }, w2 = { id: 2 }, w3 = { id: 3 }, w4 = { id: 4 }, w5 = { id: 5 };
  const a = enhanceArray([w1, w2]);
  assert.equal(a.includes(w1), true);
  assert.equal(a.includes(w3), false);
  assert.equal(a.indexOf(w3), -1);

  a.push(w3, w4);
  assert.equal(a.includes(w3), true);
  assert.equal(a.includes(w4), true);
  assert.equal(a.length, 4);

  a.sort((x, y) => y.id - x.id);
  assert.equal(a.includes(w1), true);
  assert.equal(a.indexOf(w1), 3);

  assert.equal(a.pop(), w1);
  assert.equal(a.includes(w1), false);
  assert.equal(a.indexOf(w1), -1);

  assert.equal(a.shift(), w4);
  assert.equal(a.includes(w4), false);

  a.unshift(w5);
  assert.equal(a.includes(w5), true);
  assert.equal(a[0], w5);

  const rem = a.splice(1, 1, w1);
  assert.equal(rem.length, 1);
  assert.equal(a.includes(rem[0]), false);
  assert.equal(a.includes(w1), true);
});

test('duplicates-and-same-value-zero-and-fromIndex', () => {
  const obj = { k: 1 };
  const a = enhanceArray([obj, obj, NaN, -0, 42]);
  assert.equal(a.includes(NaN), true);
  assert.equal(a.includes(+0), true);
  assert.equal(a.includes(obj), true);
  assert.equal(a.includes(42, 4), true);
  assert.equal(a.includes(42, 5), false);
  assert.equal(a.includes(obj, 2), false);

  // Removing one duplicate keeps includes(obj) === true until second is removed
  a.splice(0, 1);
  assert.equal(a.includes(obj), true);
  a.splice(0, 1);
  assert.equal(a.includes(obj), false);
});

test('self-heals-on-direct-length-mutation', () => {
  const stats = { arraysEnhanced: 0, rebuilds: 0, fastIncludes: 0, fastIndexOfMiss: 0 };
  const w1 = { id: 1 }, w2 = { id: 2 };
  const a = enhanceArray([w1, w2], stats);
  assert.equal(stats.rebuilds, 1);
  a.length = 0;
  assert.equal(a.includes(w1), false);
  assert.equal(stats.rebuilds, 2);
});

test('lane-reassignment-filter-and-clean-uninstall', () => {
  const w1 = { jobId: 'a' }, w2 = { jobId: 'b' }, w3 = { jobId: 'a' };
  const lane = { activeTotal: 1, waiters: [w1, w2, w3] };
  const lanes = new Map([['ffmpeg', lane]]);
  const h = install(lanes, { publishGlobal: false });
  assert.equal(h.active, true);
  assert.equal(h.stats.lanesAttached, 1);
  assert.equal(lane.waiters.includes(w2), true);
  assert.equal(h.stats.fastIncludes, 1);

  // Simulate BZ() abort filter reassignment
  lane.waiters = lane.waiters.filter(w => w.jobId !== 'a');
  assert.equal(lane.waiters.length, 1);
  assert.equal(h.stats.reassignments, 1);
  assert.equal(Boolean(lane.waiters[MARK]), true);
  assert.equal(lane.waiters.includes(w1), false);
  assert.equal(lane.waiters.includes(w2), true);

  // Clean rollback
  assert.equal(h.uninstall(), true);
  assert.equal(h.active, false);
  assert.equal(lane.waiters[MARK], undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(lane.waiters, 'includes'), false);
  assert.equal(lane.waiters.includes(w2), true);
  assert.equal(lane.waiters.includes(w1), false);
  assert.equal(h.uninstall(), false);
});

test('o1-performance-vs-on2-on-5000-waiters', () => {
  const items = Array.from({ length: 5000 }, (_, i) => ({ id: i, checkAbort: () => {} }));
  const plain = [...items];
  const fast = enhanceArray([...items]);

  const t0 = performance.now();
  let c1 = 0;
  for (let i = 0; i < plain.length; i++) if (plain.includes(plain[i])) c1++;
  const plainMs = performance.now() - t0;

  const t1 = performance.now();
  let c2 = 0;
  for (let i = 0; i < fast.length; i++) if (fast.includes(fast[i])) c2++;
  const fastMs = performance.now() - t1;

  assert.equal(c1, 5000);
  assert.equal(c2, 5000);
  console.log(`  BENCH 5000x includes(): plain=${plainMs.toFixed(2)}ms fast=${fastMs.toFixed(2)}ms speedup=${(plainMs / Math.max(0.01, fastMs)).toFixed(0)}x`);
  assert.ok(fastMs < 10, `expected O(1) fast path <10ms, got ${fastMs}ms`);
});

console.log(`ALL ${passed} TESTS PASSED`);
