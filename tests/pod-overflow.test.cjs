'use strict';
const assert = require('node:assert');
const M = require('../node/pod-overflow.cjs');

const base = { cfg: { ...M.DEFAULTS }, workload: 'brollAnalysis', operation: 'B-roll shot trim', remote: false, poolOn: true,
  podFree: 0, podSlots: 16, podWaiters: 20, homeCapacity: 48, homeActive: 10, homeQueued: 0, localInFlight: 0 };
const d = over => M.decide({ ...base, ...over });

(async () => {
  // decide: the pod keeps first call
  assert.strictEqual(d({}), 'home');
  assert.strictEqual(d({ operation: 'B-roll shot trim (footage reuse)' }), 'home');
  assert.strictEqual(d({ cfg: { ...M.DEFAULTS, enabled: false } }), 'off');
  assert.strictEqual(d({ workload: 'animations' }), 'other work');
  assert.strictEqual(d({ operation: 'B-roll shot detection' }), 'other work');
  assert.strictEqual(d({ remote: true }), 'native');
  assert.strictEqual(d({ poolOn: false }), 'native');
  assert.strictEqual(d({ podFree: 1 }), 'pod free');
  assert.strictEqual(d({ podWaiters: 7 }), 'pod queue short', '16 slots x 0.5 = 8 waiters must stay queued for the pod');
  assert.strictEqual(d({ podWaiters: 8 }), 'home');
  assert.strictEqual(d({ podSlots: 0, podWaiters: 0 }), 'home', 'no ready pod (booting): trims go local at once, also without a backlog');
  assert.strictEqual(d({ podSlots: 0, podWaiters: 0, homeQueued: 500, homeActive: 48, localInFlight: 900 }), 'home', 'a booting pod cannot help: Home limits do not hold trims back');
  assert.strictEqual(d({ podSlots: 0, homeCapacity: 0 }), 'home away', 'Home unreachable: the app keeps its own way');
  assert.strictEqual(d({ podSlots: 0, podWaiters: 3, cfg: { ...M.DEFAULTS, bootLocal: false } }), 'pod queue short', 'bootLocal off = v1 behaviour');
  assert.strictEqual(d({ podSlots: 0, podWaiters: 4, cfg: { ...M.DEFAULTS, bootLocal: false } }), 'home');
  assert.strictEqual(d({ homeCapacity: 0 }), 'home away');
  assert.strictEqual(d({ homeActive: 48 }), 'home full');
  assert.strictEqual(d({ homeQueued: 6 }), 'home queue');
  assert.strictEqual(d({ localInFlight: 32 }), 'local limit');

  // knob
  assert.deepStrictEqual(M.readKnob('x', () => { throw new Error('ENOENT'); }), M.DEFAULTS);
  assert.deepStrictEqual(M.readKnob('x', () => '{"enabled":false,"minPodWaiters":10,"waiterFactor":1,"maxHomeQueued":12,"maxLocal":20,"bootLocal":false}'),
    { enabled: false, minPodWaiters: 10, waiterFactor: 1, maxHomeQueued: 12, maxLocal: 20, bootLocal: false });
  assert.deepStrictEqual(M.readKnob('x', () => '{"minPodWaiters":-1,"waiterFactor":"x","maxHomeQueued":0,"maxLocal":9999}'), M.DEFAULTS);
  assert.deepStrictEqual(M.readKnob('x', () => 'not json'), M.DEFAULTS);

  // createPodOverflow with fakes
  let t = 1e6, remote = false, on = true, waiting = 20, homeReads = 0;
  const pods = [{ state: 'ready', inflight: 8 }, { state: 'ready', inflight: 8 }, { state: 'booting', inflight: 0 }, { state: 'ready', inflight: 0, capabilities: { fflow: false } }];
  const home = { capacity: 48, active: 10, queuedKinds: { 'video-trim': 0, 'video-normalize': 900 } };
  const o = M.createPodOverflow({ isRemote: () => remote, poolOn: w => on && w === 'brollAnalysis', pods: () => pods, slotsOf: () => 8,
    waiters: () => waiting, homeStats: () => { homeReads += 1; return home; }, settings: () => ({ ...M.DEFAULTS }), now: () => t });
  const trim = { jobId: 'j1', operation: 'B-roll shot trim', workload: 'brollAnalysis' };

  assert.strictEqual(o.shouldRunLocal({ ...trim, workload: 'animations' }), false);
  assert.strictEqual(o.shouldRunLocal({ ...trim, jobId: null }), false);
  assert.strictEqual(homeReads, 0, 'other work never reads the Home queue');
  assert.strictEqual(o.shouldRunLocal(trim), true);
  // a burst inside one second: the cached Home queue count grows with what was sent, so the burst stops at maxHomeQueued
  let sent = 1;
  for (let i = 0; i < 20; i += 1) if (o.shouldRunLocal(trim)) sent += 1;
  assert.strictEqual(sent, 6, 'burst limited to maxHomeQueued');
  assert.strictEqual(homeReads, 1, 'Home stats read once per second');
  assert.strictEqual(o.stats.pod['home queue'], 15);
  t += 1000;
  assert.strictEqual(o.shouldRunLocal(trim), true, 'next second: fresh Home state');
  pods[0].inflight = 7;
  assert.strictEqual(o.shouldRunLocal(trim), false, 'a free pod slot wins');
  assert.strictEqual(o.stats.pod['pod free'], 1);
  pods[0].inflight = 8; waiting = 7;
  assert.strictEqual(o.shouldRunLocal(trim), false);
  assert.strictEqual(o.stats.pod['pod queue short'], 1);
  waiting = 20; remote = true;
  assert.strictEqual(o.shouldRunLocal(trim), false);
  remote = false; on = false;
  assert.strictEqual(o.shouldRunLocal(trim), false);
  assert.strictEqual(o.stats.pod.native, 2);
  on = true;

  // a pod without the fflow service does not count as capacity: all usable slots busy -> Home
  t += 1000;
  assert.strictEqual(o.shouldRunLocal(trim), true);

  // runLocal: counts, passes result and error through
  let release;
  const p = o.runLocal(() => new Promise(r => { release = r; }));
  assert.strictEqual(o.stats.localInFlight, 1);
  t += 4000; release('ok');
  assert.strictEqual(await p, 'ok');
  assert.deepStrictEqual([o.stats.localInFlight, o.stats.localDone, o.stats.localAvgSec], [0, 1, 4]);
  await assert.rejects(o.runLocal(async () => { throw new Error('boom'); }), /boom/);
  assert.deepStrictEqual([o.stats.localInFlight, o.stats.localFailed], [0, 1]);

  // errors inside the probes never send work anywhere new
  const broken = M.createPodOverflow({ isRemote: () => false, poolOn: () => true, pods: () => { throw new Error('x'); }, slotsOf: () => 8,
    waiters: () => 20, homeStats: () => home, settings: () => ({ ...M.DEFAULTS }), now: () => t });
  assert.strictEqual(broken.shouldRunLocal(trim), false);
  assert.strictEqual(broken.stats.errors, 1);

  // v2: backlog counted by the module itself (the pool's waiter list stays empty while a pod boots or is full)
  {
    let t2 = 5e6, w2 = 0;
    const full = [{ state: 'ready', inflight: 6 }];
    const o2 = M.createPodOverflow({ isRemote: () => false, poolOn: () => true, pods: () => full, slotsOf: () => 6, waiters: () => w2,
      homeStats: () => ({ capacity: 48, active: 5, queuedKinds: {} }), settings: () => ({ ...M.DEFAULTS }), now: () => t2 });
    const meta = { operation: 'B-roll shot trim', workload: 'brollAnalysis' };
    const starts = [];
    const podPath = fn => new Promise(resolve => starts.push(() => resolve(fn())));   // the pod path calls the work later
    assert.strictEqual(o2.shouldRunLocal(trim), false, 'pod full, nothing waiting yet: first trims queue for the pod');
    const p1 = o2.runPod(meta, () => 'a', podPath), p2 = o2.runPod(meta, () => 'b', podPath), p3 = o2.runPod(meta, () => 'c', podPath);
    assert.strictEqual(o2.stats.pendingPod, 3);
    assert.strictEqual(o2.shouldRunLocal(trim), false, '3 wait for 6 full slots, the mark is max(4, 3) = 4: still the pod path');
    void [p1, p2, p3];
  }
  {
    let t3 = 6e6;
    const full = [{ state: 'ready', inflight: 6 }];
    const o3 = M.createPodOverflow({ isRemote: () => false, poolOn: () => true, pods: () => full, slotsOf: () => 6, waiters: () => 0,
      homeStats: () => ({ capacity: 48, active: 5, queuedKinds: {} }), settings: () => ({ ...M.DEFAULTS }), now: () => t3 });
    const meta = { operation: 'B-roll shot trim', workload: 'brollAnalysis' };
    const starts = [];
    const podPath = fn => new Promise((resolve, reject) => starts.push({ go: () => resolve(fn()), fail: e => reject(e) }));
    const ps = [1, 2, 3, 4].map(i => o3.runPod(meta, () => 'r' + i, podPath));
    assert.strictEqual(o3.stats.pendingPod, 4);
    assert.strictEqual(o3.shouldRunLocal(trim), true, '4 wait for the full pod -> the next trim goes to Home');
    starts[0].go();
    assert.strictEqual(await ps[0], 'r1');
    assert.deepStrictEqual([o3.stats.pendingPod, o3.stats.podStarted], [3, 1], 'a started trim no longer counts as waiting');
    assert.strictEqual(o3.shouldRunLocal(trim), false, 'backlog below the mark again');
    starts[1].fail(new Error('pod lost'));
    await assert.rejects(ps[1], /pod lost/);
    await Promise.resolve();
    assert.strictEqual(o3.stats.pendingPod, 2, 'a pod path that fails before the work started is not counted forever');
    assert.strictEqual(o3.runPod({ operation: 'Custom animation', workload: 'animations' }, () => 'x', fn => fn()), 'x', 'other work passes through untouched');
    assert.strictEqual(o3.stats.pendingPod, 2);
    assert.throws(() => o3.runPod(meta, () => 'y', () => { throw new Error('sync'); }), /sync/);
    assert.strictEqual(o3.stats.pendingPod, 2);
  }
  // v2: no ready pod = local at once, counted as boot
  {
    let t4 = 7e6;
    const o4 = M.createPodOverflow({ isRemote: () => false, poolOn: () => true, pods: () => [{ state: 'booting', inflight: 0 }], slotsOf: () => 6, waiters: () => 0,
      homeStats: () => ({ capacity: 48, active: 48, queuedKinds: { 'video-trim': 700 } }), settings: () => ({ ...M.DEFAULTS }), now: () => t4 });
    for (let i = 0; i < 50; i += 1) assert.strictEqual(o4.shouldRunLocal(trim), true);
    assert.deepStrictEqual([o4.stats.home, o4.stats.boot], [50, 50]);
  }
  console.log('pod-overflow tests ok');
})().catch(e => { console.error(e); process.exit(1); });
