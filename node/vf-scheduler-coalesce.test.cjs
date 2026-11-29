'use strict';
const assert = require('node:assert/strict');
const { createCoalescer } = require('./vf-scheduler-coalesce.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS:', name);
}

(async () => {
  await test('ck-burst-coalesces-into-single-macrotask-pump', async () => {
    let ckRuns = 0;
    const c = createCoalescer({
      origCk: async () => { ckRuns++; return 'done-' + ckRuns; },
      origSk: async () => {},
      ckCoalesceMs: 30,
      publishGlobal: false,
    });
    // 50 rapid ck() calls within 1ms should coalesce into 1 run!
    const promises = [];
    for (let i = 0; i < 50; i++) promises.push(c.wrappedCk());
    const results = await Promise.all(promises);
    assert.equal(ckRuns, 1);
    assert.equal(c.stats.ckCalls, 50);
    assert.equal(c.stats.ckCoalesced, 49);
    assert.equal(c.stats.ckExecuted, 1);
    assert.ok(results.every(r => r === 'done-1'));
    c.uninstall();
  });

  await test('heavy-lane-rate-limited-with-guaranteed-trailing-run', async () => {
    const skRuns = [];
    let unblockFirst = null;
    const c = createCoalescer({
      origCk: async () => {},
      origSk: async (lane) => {
        skRuns.push({ lane, t: Date.now() });
        if (skRuns.length === 1) {
          await new Promise(r => { unblockFirst = r; });
        }
      },
      getLaneWaiterCount: lane => (lane === 'ffmpeg' ? 4000 : 2),
      heavyThreshold: 50,
      heavyIntervalMs: 50,
      publishGlobal: false,
    });

    // Trigger heavy lane (runs via setImmediate because lastRunAt=0)
    const p1 = c.wrappedSk('ffmpeg');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(skRuns.length, 1);
    assert.ok(unblockFirst);

    // Hammer 20 calls while inFlight -> MUST coalesce into ONE trailing run after p1 finishes!
    const trailing = [];
    for (let i = 0; i < 20; i++) trailing.push(c.wrappedSk('ffmpeg'));
    unblockFirst();
    await p1;
    await Promise.all(trailing);
    assert.equal(skRuns.length, 2, 'must execute guaranteed trailing run');
    assert.equal(c.stats.skCoalesced, 19);
    assert.ok(skRuns[1].t - skRuns[0].t >= 40, 'heavy lane respects interval');
    c.uninstall();
  });

  await test('light-lane-immediate-when-idle-and-yields-under-burst', async () => {
    let runs = 0;
    let ioTurnHappened = false;
    const c = createCoalescer({
      origCk: async () => {},
      origSk: async () => { runs++; },
      getLaneWaiterCount: () => 5,
      lightBurstMs: 20,
      publishGlobal: false,
    });
    // First call is immediate (0ms delay!)
    await c.wrappedSk('search');
    assert.equal(runs, 1);
    assert.equal(c.stats.skImmediate, 1);

    // Immediate burst (< 20ms) yields via setImmediate so libuv I/O breathes!
    setImmediate(() => { ioTurnHappened = true; });
    const burst = [c.wrappedSk('search'), c.wrappedSk('search'), c.wrappedSk('search')];
    await Promise.all(burst);
    assert.equal(runs, 2);
    assert.equal(c.stats.skCoalesced, 2);
    assert.equal(c.stats.skLightYielded, 1);
    assert.equal(ioTurnHappened, true);
    c.uninstall();
  });

  await test('uninstall-flushes-pending-promises-and-restores-passthrough', async () => {
    let ckRuns = 0, skRuns = 0;
    const c = createCoalescer({
      origCk: async () => { ckRuns++; },
      origSk: async () => { skRuns++; },
      getLaneWaiterCount: () => 5000,
      ckCoalesceMs: 5000,
      heavyIntervalMs: 5000,
      publishGlobal: false,
    });
    const pCk = c.wrappedCk();
    const pSk = c.wrappedSk('ffmpeg');
    assert.equal(c.uninstall(), true);
    assert.equal(c.uninstall(), false);
    // Pending promises MUST settle immediately upon uninstall (never hang!)
    await Promise.all([pCk, pSk]);
    assert.equal(ckRuns, 1);
    assert.equal(skRuns, 1);

    // Subsequent calls bypass directly to origCk / origSk
    await c.wrappedCk();
    await c.wrappedSk('ffmpeg');
    assert.equal(ckRuns, 2);
    assert.equal(skRuns, 2);
  });

  await test('setConfig-updates-live', async () => {
    const c = createCoalescer({ origCk: async () => {}, origSk: async () => {}, publishGlobal: false });
    const updated = c.setConfig({ heavyIntervalMs: 150, ckCoalesceMs: 100 });
    assert.equal(updated.heavyIntervalMs, 150);
    assert.equal(updated.ckCoalesceMs, 100);
    assert.equal(c.stats.heavyIntervalMs, 150);
    c.uninstall();
  });

  console.log(`ALL ${passed} TESTS PASSED`);
})().catch(e => { console.error(e); process.exit(1); });
