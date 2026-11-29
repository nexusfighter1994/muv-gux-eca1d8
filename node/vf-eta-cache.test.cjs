'use strict';
const assert = require('node:assert/strict');
const { createEtaCache } = require('./vf-eta-cache.cjs');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

test('caches-within-ttl-and-refreshes-after-expiry', () => {
  let clock = 1000;
  let calls = 0;
  const origObc = (jobId) => {
    calls++;
    return new Map([[`b_roll_image\0search`, { callsPerSegment: calls, jobId }]]);
  };
  const c = createEtaCache({ origObc, ttlMs: 30000, now: () => clock, publishGlobal: false });

  const r1 = c.wrappedObc('job-1');
  assert.equal(calls, 1);
  assert.equal(c.stats.misses, 1);
  assert.equal(c.stats.hits, 0);

  clock += 15000;
  const r2 = c.wrappedObc('job-1');
  assert.strictEqual(r2, r1);
  assert.equal(calls, 1);
  assert.equal(c.stats.hits, 1);

  clock += 15000; // elapsed = 30000 -> expired
  const r3 = c.wrappedObc('job-1');
  assert.notStrictEqual(r3, r1);
  assert.equal(calls, 2);
  assert.equal(c.stats.misses, 2);
  c.uninstall();
});

test('isolates-jobs-and-enforces-lru-eviction', () => {
  let clock = 1000;
  let calls = 0;
  const c = createEtaCache({
    origObc: (id) => { calls++; return new Map([[id, calls]]); },
    ttlMs: 30000,
    maxEntries: 2,
    now: () => clock,
    publishGlobal: false,
  });

  c.wrappedObc('a');
  c.wrappedObc('b');
  assert.equal(c.stats.size, 2);
  // Touch 'a' so 'b' becomes LRU
  c.wrappedObc('a');
  c.wrappedObc('c');
  assert.equal(c.stats.size, 2);
  assert.equal(c.stats.evictions, 1);
  assert.equal(calls, 3);

  // 'a' should still hit, 'b' should miss
  c.wrappedObc('a');
  assert.equal(calls, 3);
  c.wrappedObc('b');
  assert.equal(calls, 4);
  c.uninstall();
});

test('setConfig-and-clear-work-live', () => {
  let clock = 1000;
  let calls = 0;
  const c = createEtaCache({
    origObc: () => { calls++; return new Map(); },
    ttlMs: 30000,
    now: () => clock,
    publishGlobal: false,
  });

  c.wrappedObc('x');
  clock += 10000;
  c.setConfig({ ttlMs: 5000 });
  c.wrappedObc('x');
  assert.equal(calls, 2);

  assert.equal(c.clear(), 1);
  assert.equal(c.stats.size, 0);
  c.wrappedObc('x');
  assert.equal(calls, 3);
  c.uninstall();
});

test('propagates-errors-without-caching-failures', () => {
  let calls = 0;
  const c = createEtaCache({
    origObc: () => {
      calls++;
      if (calls === 1) throw new Error('db busy');
      return new Map([['ok', 1]]);
    },
    ttlMs: 30000,
    publishGlobal: false,
  });

  assert.throws(() => c.wrappedObc('j1'), /db busy/);
  assert.equal(c.stats.errors, 1);
  assert.equal(c.stats.size, 0);
  const ok = c.wrappedObc('j1');
  assert.equal(ok.get('ok'), 1);
  assert.equal(calls, 2);
  c.uninstall();
});

test('uninstall-restores-passthrough-and-cleans-global', () => {
  let calls = 0;
  const c = createEtaCache({
    origObc: () => { calls++; return new Map(); },
    ttlMs: 30000,
    publishGlobal: true,
  });
  assert.strictEqual(globalThis.__vfEtaCache, c);
  c.wrappedObc('j1');
  c.wrappedObc('j1');
  assert.equal(calls, 1);

  assert.equal(c.uninstall(), true);
  assert.equal(c.uninstall(), false);
  assert.equal(globalThis.__vfEtaCache, undefined);
  assert.equal(c.active, false);

  c.wrappedObc('j1');
  c.wrappedObc('j1');
  assert.equal(calls, 3);
});

console.log(`ALL ${passed} TESTS PASSED`);
