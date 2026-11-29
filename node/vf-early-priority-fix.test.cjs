'use strict';
// Unit tests for vf-early-priority-fix.cjs (run with: node vf-early-priority-fix.test.cjs).

const assert = require('node:assert/strict');
const mod = require('./vf-early-priority-fix.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

(async () => {
  await test('priority sort order: interactive "" < Tier 0 < Tier 1 < demoted fallback "1~|" < Tier 2 < Tier 4', () => {
    const items = [
      '4|08|2026-11-29|job-late',
      '2|00|2026-11-29|job-asm',
      mod.demotedPriorityFor('4|08|2026-11-29|job-late'),
      '1|06|2026-11-29|job-early-prep',
      '0|10|2026-11-29|job-early-plan',
      '',
    ];
    items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(items, [
      '',
      '0|10|2026-11-29|job-early-plan',
      '1|06|2026-11-29|job-early-prep',
      '1~|4|08|2026-11-29|job-late',
      '2|00|2026-11-29|job-asm',
      '4|08|2026-11-29|job-late',
    ]);
  });

  await test('demotes late-stage ffmpegHomeFallback behind early-stage jobs on install and on every sort()', () => {
    const jobs = new Map([
      ['early1', { priority: '1|06|2026-11-29T05:34|early1' }],
      ['early0', { priority: '0|10|2026-11-29T05:00|early0' }],
      ['late4', { priority: '4|08|2026-11-29T05:03|late4' }],
    ]);
    const wFallback = { jobId: 'late4', priority: '', resourceKey: 'ffmpegHomeFallback' };
    const wInteractiveVoiceCut = { jobId: 'late4', priority: '', resourceKey: 'ffmpeg' };
    const wEarly1 = { jobId: 'early1', priority: '1|06|2026-11-29T05:34|early1', resourceKey: 'ffmpeg' };
    const wEarly0 = { jobId: 'early0', priority: '0|10|2026-11-29T05:00|early0', resourceKey: 'ffmpeg' };
    const wLateReg = { jobId: 'late4', priority: '4|08|2026-11-29T05:03|late4', resourceKey: 'fflowComposition' };
    const waiters = [wFallback, wLateReg, wEarly1, wEarly0, wInteractiveVoiceCut];
    const lanes = new Map([['ffmpeg', { waiters }]]);

    let earlyEnabled = true;
    let wakes = 0;
    const handle = mod.install({
      getJobs: () => jobs,
      getLanes: () => lanes,
      wake: () => { wakes++; },
      settings: () => ({ earlyPhasePriority: earlyEnabled }),
      publishGlobal: false,
    });

    assert.equal(wakes, 1);
    assert.equal(wFallback.priority, '1~|4|08|2026-11-29T05:03|late4');
    // Non-fallback interactive waiter (e.g. voiceover-cut) stays ""
    assert.equal(wInteractiveVoiceCut.priority, '');

    // Push a BRAND-NEW ffmpegHomeFallback waiter and invoke waiters.sort() (as B5i does)
    const wFallback2 = { jobId: 'late4', priority: '', resourceKey: 'ffmpegHomeTrimFallback' };
    waiters.push(wFallback2);
    waiters.sort((a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0));

    assert.equal(waiters[0], wInteractiveVoiceCut);
    assert.equal(waiters[1], wEarly0);
    assert.equal(waiters[2], wEarly1);
    assert.equal(waiters[3], wFallback);
    assert.equal(waiters[4], wFallback2);
    assert.equal(waiters[5], wLateReg);
    assert.equal(handle.stats.demoted, 2);

    // Turning earlyPhasePriority OFF restores demoted waiters to ""
    earlyEnabled = false;
    handle.normalizeAll();
    assert.equal(wFallback.priority, '');
    assert.equal(wFallback2.priority, '');
    assert.equal(handle.stats.restored, 2);

    // Uninstall cleans up sort wrapper cleanly
    assert.equal(handle.uninstall(), true);
    assert.equal(Object.prototype.hasOwnProperty.call(waiters, 'sort'), false);
  });

  await test('memory gate admits early-stage audio ffmpeg on live_headroom/app_budget above floor, respects pressure & floor', async () => {
    const jobs = new Map([
      ['early1', { priority: '1|06|t|early1' }],
      ['late4', { priority: '4|08|t|late4' }],
    ]);
    const lanes = new Map([['ffmpeg', { waiters: [] }]]);

    let freeMb = 21000;
    let nativeResponse = { allowed: false, wait: { reasonKey: 'live_headroom', predictedSlotMb: 1592 } };
    const origGate = Object.assign(async () => nativeResponse, {
      headroomStats: () => ({ ok: true }),
      __vfRealHeadroomVersion: 'real-headroom-v9',
    });
    let currentGate = origGate;

    const handle = mod.install({
      getJobs: () => jobs,
      getLanes: () => lanes,
      getMemoryGate: () => currentGate,
      setMemoryGate: (g) => { currentGate = g; },
      settings: () => ({ earlyPhasePriority: true }),
      headroomSettings: () => ({ enabled: true, floorMb: 9216, hardFloorMb: 8192 }),
      available: () => freeMb,
      publishGlobal: false,
    });

    // Preserves inner properties
    assert.equal(currentGate.__vfRealHeadroomVersion, 'real-headroom-v9');
    assert.deepEqual(currentGate.headroomStats(), { ok: true });

    // 1. Early-stage audio ffmpeg (key==='ffmpeg', !opKey) admitted on live_headroom when 21 GB free
    let r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: null, jobId: 'early1' });
    assert.deepEqual(r, { allowed: true });
    assert.equal(handle.stats.gatePassed, 1);

    // 2. Also admitted on app_budget
    nativeResponse = { allowed: false, wait: { reasonKey: 'app_budget', predictedSlotMb: 1592 } };
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: null, jobId: 'early1' });
    assert.deepEqual(r, { allowed: true });
    assert.equal(handle.stats.gatePassed, 2);

    // 3. NEVER overrides kernel memory pressure
    nativeResponse = { allowed: false, wait: { reasonKey: 'pressure' } };
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: null, jobId: 'early1' });
    assert.equal(r.allowed, false);

    // 4. NEVER overrides for late-stage chunkRender job
    nativeResponse = { allowed: false, wait: { reasonKey: 'live_headroom' } };
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: null, jobId: 'late4' });
    assert.equal(r.allowed, false);

    // 5. NEVER overrides for non-audio opKey (e.g. b_roll_video) or ffmpegHomeFallback
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: 'b_roll_video', jobId: 'early1' });
    assert.equal(r.allowed, false);
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpegHomeFallback', opKey: null, jobId: 'early1' });
    assert.equal(r.allowed, false);

    // 6. Respects floorMb (9216) + 512 = 9728 MB safety floor
    freeMb = 9500;
    r = await currentGate({ lane: 'ffmpeg', key: 'ffmpeg', opKey: null, jobId: 'early1' });
    assert.equal(r.allowed, false);
    assert.equal(handle.stats.gateDeferred, 1);

    // 7. Uninstall restores original gate
    handle.uninstall();
    assert.equal(currentGate, origGate);
  });

  await test('early-stage Home fallback keeps priority "" while late-stage Home fallback is demoted', () => {
    const jobs = new Map([
      ['early1', { priority: '1|06|t|early1' }],
      ['late4', { priority: '4|10|t|late4' }],
    ]);
    const wEarlyFb = { jobId: 'early1', priority: '', resourceKey: 'ffmpegHomeFallback' };
    const wLateFb = { jobId: 'late4', priority: '', resourceKey: 'ffmpegHomeFallback' };
    const lanes = new Map([['ffmpeg', { waiters: [wLateFb, wEarlyFb] }]]);

    const handle = mod.install({
      getJobs: () => jobs,
      getLanes: () => lanes,
      settings: () => ({ earlyPhasePriority: true }),
      publishGlobal: false,
    });

    assert.equal(wEarlyFb.priority, '');
    assert.equal(wLateFb.priority, '1~|4|10|t|late4');
    handle.uninstall();
  });

  console.log(`\nALL ${passed} TESTS PASSED`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
