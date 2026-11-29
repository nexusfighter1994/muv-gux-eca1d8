'use strict';
// Live zero-restart scheduler ck()/sk() macrotask coalescer (H14).
// Problem: Every provider op completion (including 0.1ms failed imageSearch during upstream
// Render-Auth RP-6070BDF1 blips) invokes finish() -> ck() -> Promise.all(16 lanes.map(sk)).
// When ffmpeg has ~4,000 waiters and siglip has ~1,600 waiters, repeated ck()/sk() calls re-enter
// sk() synchronously via microtasks (processTicksAndRejections 60.2%, runMicrotasks 34.7%),
// burning >425k O5i/hbe checks/sec and starving libuv TCP accept() on :8000 (Recv-Q 0->69->511,
// Docker unhealthy, Home PC starved).
// Fix (100% reversible via uninstall()):
//   1. Coalesce burst ck() calls into a single macrotask timer (default 75ms) so all callers share
//      one pump and libuv always processes TCP accept / /api/health / Home HTTP between pumps.
//   2. For heavy lanes (waiters > heavyThreshold=50, e.g. ffmpeg & siglip), coalesce sk(lane) to
//      at most once per heavyIntervalMs (100ms) via macrotask timer (with guaranteed trailing run
//      if triggered while inFlight, so no waiter is ever stranded).
//   3. For light lanes (waiters <= 50), run immediately on normal calls and yield via setImmediate
//      only when hammered within lightBurstMs (5ms) or while inFlight (breaks microtask starvation
//      with <1ms latency).

const DEFAULT_HEAVY_THRESHOLD = 50;
const DEFAULT_HEAVY_INTERVAL_MS = 200;
const DEFAULT_CK_COALESCE_MS = 150;
const DEFAULT_LIGHT_BURST_MS = 20;
const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');

// Always detach timers & drained scheduler pumps from any active job's AsyncLocalStorage
// so an aborted job's vidforge.job-work store can NEVER leak across setTimeout into other jobs.
function runDetached(fn) {
  const ctx = globalThis[JOB_WORK_SYMBOL]?.context;
  if (ctx && typeof ctx.exit === 'function' && ctx.getStore?.() !== undefined) {
    return ctx.exit(fn);
  }
  return fn();
}

function createCoalescer({
  origCk,
  origSk,
  getLaneWaiterCount = () => 0,
  heavyThreshold = DEFAULT_HEAVY_THRESHOLD,
  heavyIntervalMs = DEFAULT_HEAVY_INTERVAL_MS,
  ckCoalesceMs = DEFAULT_CK_COALESCE_MS,
  lightBurstMs = DEFAULT_LIGHT_BURST_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  scheduleImmediate = setImmediate,
  publishGlobal = true,
} = {}) {
  if (typeof origCk !== 'function' || typeof origSk !== 'function') {
    throw new TypeError('vf-scheduler-coalesce requires origCk and origSk functions');
  }

  let active = true;
  let cfg = { heavyThreshold, heavyIntervalMs, ckCoalesceMs, lightBurstMs };

  const stats = {
    version: 'vf-scheduler-coalesce-v2',
    installedAt: new Date().toISOString(),
    active: true,
    heavyThreshold: cfg.heavyThreshold,
    heavyIntervalMs: cfg.heavyIntervalMs,
    ckCoalesceMs: cfg.ckCoalesceMs,
    lightBurstMs: cfg.lightBurstMs,
    ckCalls: 0,
    ckCoalesced: 0,
    ckExecuted: 0,
    skCalls: 0,
    skCoalesced: 0,
    skExecuted: 0,
    skHeavyDelayed: 0,
    skLightYielded: 0,
    skImmediate: 0,
  };

  // --- Per-lane sk(lane) coalescing with guaranteed trailing execution ---
  const laneStates = new Map();

  function getLaneState(lane) {
    let st = laneStates.get(lane);
    if (!st) {
      st = {
        inFlight: false,
        lastRunAt: 0,
        pending: null, // { promise, resolve, reject, timer, isImmediate, scheduled }
      };
      laneStates.set(lane, st);
    }
    return st;
  }

  function safeWaiterCount(lane) {
    try {
      const n = getLaneWaiterCount(lane);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function runLaneNow(lane, st, settlePending) {
    st.inFlight = true;
    st.lastRunAt = now();
    stats.skExecuted++;
    let p;
    try {
      p = Promise.resolve(runDetached(() => origSk(lane)));
    } catch (err) {
      p = Promise.reject(err);
    }
    return p.then(
      val => {
        st.inFlight = false;
        if (settlePending) settlePending.resolve(val);
        if (st.pending && !st.pending.scheduled) {
          scheduleLanePending(lane, st);
        }
        return val;
      },
      err => {
        st.inFlight = false;
        if (settlePending) settlePending.reject(err);
        if (st.pending && !st.pending.scheduled) {
          scheduleLanePending(lane, st);
        }
        throw err;
      }
    );
  }

  function scheduleLanePending(lane, st) {
    const pend = st.pending;
    if (!pend || pend.scheduled) return;
    pend.scheduled = true;

    const fire = () => runDetached(() => {
      if (st.pending !== pend) return;
      st.pending = null;
      pend.timer = null;
      runLaneNow(lane, st, pend).catch(() => {});
    });

    if (!active) {
      fire();
      return;
    }

    const waiters = safeWaiterCount(lane);
    const isHeavy = waiters > cfg.heavyThreshold;
    if (isHeavy) {
      const elapsed = now() - st.lastRunAt;
      const delay = Math.max(0, cfg.heavyIntervalMs - elapsed);
      stats.skHeavyDelayed++;
      if (delay > 0) {
        pend.isImmediate = false;
        pend.timer = runDetached(() => setTimer(fire, delay));
        if (pend.timer && typeof pend.timer.unref === 'function') pend.timer.unref();
      } else {
        pend.isImmediate = true;
        pend.timer = runDetached(() => scheduleImmediate(fire));
      }
    } else {
      stats.skLightYielded++;
      pend.isImmediate = true;
      pend.timer = runDetached(() => scheduleImmediate(fire));
    }
  }

  function wrappedSk(lane) {
    if (!active) return origSk(lane);
    stats.skCalls++;
    const st = getLaneState(lane);

    // Already have a pending coalesced run queued for this lane -> share its promise
    if (st.pending) {
      stats.skCoalesced++;
      return st.pending.promise;
    }

    const waiters = safeWaiterCount(lane);
    const isHeavy = waiters > cfg.heavyThreshold;
    const elapsed = now() - st.lastRunAt;

    // Fast path for light lanes when idle and not hammered in a tight microtask burst
    if (!st.inFlight && !isHeavy && elapsed >= cfg.lightBurstMs) {
      stats.skImmediate++;
      return runLaneNow(lane, st, null);
    }

    // Create deferred coalesced run
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const pend = { promise, resolve, reject, timer: null, isImmediate: false, scheduled: false };
    st.pending = pend;

    // If not currently in-flight, schedule immediately; if in-flight, runLaneNow's completion
    // will schedule it cleanly right after the current pass ends (guaranteed trailing run!).
    if (!st.inFlight) {
      scheduleLanePending(lane, st);
    }
    return promise;
  }

  // --- Global ck() macrotask coalescing ---
  let ckPending = null; // { promise, resolve, reject, timer }

  function wrappedCk() {
    if (!active) return origCk();
    stats.ckCalls++;
    if (ckPending) {
      stats.ckCoalesced++;
      return ckPending.promise;
    }
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const pend = { promise, resolve, reject, timer: null };
    ckPending = pend;

    const fire = () => runDetached(() => {
      if (ckPending !== pend) return;
      ckPending = null;
      pend.timer = null;
      stats.ckExecuted++;
      Promise.resolve()
        .then(() => origCk())
        .then(pend.resolve, pend.reject);
    });

    const delay = cfg.ckCoalesceMs;
    if (delay > 0) {
      pend.timer = runDetached(() => setTimer(fire, delay));
      if (pend.timer && typeof pend.timer.unref === 'function') pend.timer.unref();
    } else {
      pend.timer = runDetached(() => scheduleImmediate(fire));
    }
    return promise;
  }

  function setConfig(next = {}) {
    if (Number.isFinite(next.heavyThreshold) && next.heavyThreshold >= 0) {
      cfg.heavyThreshold = Math.floor(next.heavyThreshold);
      stats.heavyThreshold = cfg.heavyThreshold;
    }
    if (Number.isFinite(next.heavyIntervalMs) && next.heavyIntervalMs >= 0) {
      cfg.heavyIntervalMs = Math.floor(next.heavyIntervalMs);
      stats.heavyIntervalMs = cfg.heavyIntervalMs;
    }
    if (Number.isFinite(next.ckCoalesceMs) && next.ckCoalesceMs >= 0) {
      cfg.ckCoalesceMs = Math.floor(next.ckCoalesceMs);
      stats.ckCoalesceMs = cfg.ckCoalesceMs;
    }
    if (Number.isFinite(next.lightBurstMs) && next.lightBurstMs >= 0) {
      cfg.lightBurstMs = Math.floor(next.lightBurstMs);
      stats.lightBurstMs = cfg.lightBurstMs;
    }
    return { ...cfg };
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    stats.active = false;
    api.active = false;

    // Flush any pending ck() timer immediately so no awaiting promise hangs
    if (ckPending) {
      const pend = ckPending;
      ckPending = null;
      if (pend.timer) {
        try { clearTimer(pend.timer); } catch {}
      }
      runDetached(() => Promise.resolve().then(() => origCk()).then(pend.resolve, pend.reject));
    }

    // Flush any pending per-lane timers immediately
    for (const [lane, st] of laneStates) {
      if (st.pending) {
        const pend = st.pending;
        st.pending = null;
        if (pend.timer && !pend.isImmediate) {
          try { clearTimer(pend.timer); } catch {}
        }
        runDetached(() => Promise.resolve().then(() => origSk(lane)).then(pend.resolve, pend.reject));
      }
    }

    if (publishGlobal && globalThis.__vfSchedulerCoalesce === api) {
      delete globalThis.__vfSchedulerCoalesce;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    wrappedCk,
    wrappedSk,
    origCk,
    origSk,
    setConfig,
    uninstall,
  };
  if (publishGlobal) globalThis.__vfSchedulerCoalesce = api;
  return api;
}

module.exports = {
  createCoalescer,
  DEFAULT_HEAVY_THRESHOLD,
  DEFAULT_HEAVY_INTERVAL_MS,
  DEFAULT_CK_COALESCE_MS,
  DEFAULT_LIGHT_BURST_MS,
};
