'use strict';
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createCostThrottle } = require('./vf-cost-throttle.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS:', name);
}

const keepAlive = setInterval(() => {}, 1000);
(async () => {
  try {
    await test('coalesces-burst-and-flushes-trailing', async () => {
      let runs = 0;
      const seen = [];
      const ct = createCostThrottle({
        origC5n: (id) => { runs++; seen.push(id); return { total: runs }; },
        intervalMs: 1000,
        publishGlobal: false,
      });
      // First call runs immediately
      const r1 = ct.wrappedC5n('jobA');
      assert.equal(runs, 1);
      assert.equal(r1.total, 1);
      // 50 rapid calls coalesce
      for (let i = 0; i < 50; i++) ct.wrappedC5n('jobA');
      assert.equal(runs, 1);
      assert.equal(ct.stats.coalesced, 50);
      assert.equal(ct.stats.pendingJobs, 1);
      // Different job runs immediately without waiting for jobA
      ct.wrappedC5n('jobB');
      assert.equal(runs, 2);
      // Wait for trailing flush on jobA
      await new Promise(r => setTimeout(r, 1100));
      assert.equal(runs, 3);
      assert.equal(ct.stats.executedTrailing, 1);
      assert.equal(ct.stats.pendingJobs, 0);
      ct.uninstall();
    });

    await test('uninstall-flushes-dirty-and-restores-passthrough', async () => {
      let runs = 0;
      const ct = createCostThrottle({
        origC5n: () => { runs++; return { total: runs }; },
        intervalMs: 60000,
        publishGlobal: false,
      });
      ct.wrappedC5n('job1');
      ct.wrappedC5n('job1');
      ct.wrappedC5n('job1');
      assert.equal(runs, 1);
      assert.equal(ct.uninstall(), true);
      assert.equal(runs, 2, 'must flush dirty trailing update on uninstall');
      assert.equal(ct.uninstall(), false);
      ct.wrappedC5n('job1');
      assert.equal(runs, 3, 'passthrough after uninstall');
    });

    await test('detaches-from-vidforge-job-work-AsyncLocalStorage', async () => {
      const sym = Symbol.for('vidforge.job-work');
      const prev = globalThis[sym];
      const als = new AsyncLocalStorage();
      globalThis[sym] = { context: als };
      try {
        const stores = [];
        const ct = createCostThrottle({
          origC5n: () => { stores.push(als.getStore()); return {}; },
          intervalMs: 1000,
          publishGlobal: false,
        });
        await als.run({ jobId: 'ghost-88e57796', aborted: true }, async () => {
          ct.wrappedC5n('jobX');
          ct.wrappedC5n('jobX');
          await new Promise(r => setTimeout(r, 1100));
        });
        assert.equal(stores.length, 2);
        assert.equal(stores[0], undefined, 'immediate run must detach ALS');
        assert.equal(stores[1], undefined, 'trailing timer must detach ALS');
        ct.uninstall();
      } finally {
        if (prev === undefined) delete globalThis[sym];
        else globalThis[sym] = prev;
      }
    });

    await test('setIntervalMs-and-empty-jobId-passthrough', async () => {
      let runs = 0;
      const ct = createCostThrottle({
        origC5n: () => ++runs,
        intervalMs: 5000,
        publishGlobal: false,
      });
      assert.equal(ct.setIntervalMs(20000), 20000);
      assert.equal(ct.stats.intervalMs, 20000);
      ct.wrappedC5n(null);
      assert.equal(runs, 1);
      ct.uninstall();
    });

    assert.equal(passed, 4);
    console.log(`vf-cost-throttle tests: ALL ${passed} PASSED`);
  } finally {
    clearInterval(keepAlive);
  }
})().catch(e => { clearInterval(keepAlive); console.error(e); process.exit(1); });
