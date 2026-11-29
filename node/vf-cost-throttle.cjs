'use strict';
// vf-custom:vf-cost-throttle-v1 (H22, 2026-11-29)
// Problem: Every recordUsage() call (PE() in index.mjs, 10-30x/sec across 11 active jobs)
// synchronously runs c5n(jobId) -> s5n(jobId) -> SELECT * FROM usage_records WHERE job_id = ?
// (up to 7,351+ rows for mega-videos) + JSON.parse + SQLite pricing lookup per row +
// UPDATE pipeline_jobs SET cost_actual_json. That O(N^2) work drove 66.2% V8 Major GC and
// 3.4s event-loop stalls, timing out Docker /api/health.
//
// Fix (100% reversible via globalThis.__vfCostThrottle.uninstall()):
//   Coalesce c5n(jobId) per jobId to at most once per intervalMs (default 15,000ms) with a
//   guaranteed trailing flush (detached from vidforge.job-work AsyncLocalStorage so no job
//   context can ever leak across timers).
//   NOTE: PE() inserts into usage_records and calls fallback budget accounting (ljt) BEFORE
//   c5n(jobId), and discards c5n()'s return value. SXe() (cost breakdown API) calls s5n()
//   directly, so UI cost breakdowns stay 100% exact on demand while pipeline_jobs.cost_actual_json
//   is updated cleanly at most every 15s (and always flushed on trailing edge / uninstall).

const VERSION = 'vf-cost-throttle-v1';
const DEFAULT_INTERVAL_MS = 15000;
const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');

function runDetached(fn) {
  const ctx = globalThis[JOB_WORK_SYMBOL]?.context;
  if (ctx && typeof ctx.exit === 'function' && ctx.getStore?.() !== undefined) {
    return ctx.exit(fn);
  }
  return fn();
}

function createCostThrottle({
  origC5n,
  intervalMs = DEFAULT_INTERVAL_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  publishGlobal = true,
} = {}) {
  if (typeof origC5n !== 'function') {
    throw new TypeError('vf-cost-throttle requires origC5n function');
  }

  let active = true;
  let cfgIntervalMs = Math.max(1000, Math.floor(Number(intervalMs) || DEFAULT_INTERVAL_MS));
  // jobId -> { lastRunAt, lastResult, timer, dirty }
  const state = new Map();

  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    intervalMs: cfgIntervalMs,
    calls: 0,
    coalesced: 0,
    executedImmediate: 0,
    executedTrailing: 0,
    errors: 0,
    lastRunMs: 0,
    maxRunMs: 0,
    lastJobId: null,
    pendingJobs: 0,
  };

  function runNow(jobId, isTrailing) {
    const st = state.get(jobId) || { lastRunAt: 0, lastResult: null, timer: null, dirty: false };
    st.dirty = false;
    st.timer = null;
    const t0 = now();
    try {
      const res = runDetached(() => origC5n(jobId));
      const dt = Math.max(0, now() - t0);
      st.lastRunAt = now();
      st.lastResult = res;
      state.set(jobId, st);
      if (isTrailing) stats.executedTrailing++;
      else stats.executedImmediate++;
      stats.lastRunMs = dt;
      if (dt > stats.maxRunMs) stats.maxRunMs = dt;
      stats.lastJobId = String(jobId).slice(0, 8);
      return res;
    } catch (err) {
      stats.errors++;
      throw err;
    } finally {
      recountPending();
    }
  }

  function recountPending() {
    let n = 0;
    for (const s of state.values()) if (s.timer) n++;
    stats.pendingJobs = n;
  }

  function wrappedC5n(jobId) {
    if (!active || !jobId) return origC5n(jobId);
    stats.calls++;
    const key = String(jobId);
    let st = state.get(key);
    const t = now();

    if (!st || (!st.timer && t - st.lastRunAt >= cfgIntervalMs)) {
      return runNow(key, false);
    }

    stats.coalesced++;
    st.dirty = true;
    if (!st.timer) {
      const delay = Math.max(50, cfgIntervalMs - (t - st.lastRunAt));
      st.timer = runDetached(() => setTimer(() => {
        if (!active) return;
        const cur = state.get(key);
        if (!cur || !cur.dirty) {
          if (cur) cur.timer = null;
          recountPending();
          return;
        }
        try {
          runNow(key, true);
        } catch {
          // Trailing refresh error already counted in stats.errors; never crash timer
        }
      }, delay));
      if (st.timer && typeof st.timer.unref === 'function') st.timer.unref();
      recountPending();
    }
    return st.lastResult;
  }

  function flushAll() {
    let flushed = 0;
    for (const [key, st] of state.entries()) {
      if (st.timer) {
        try { clearTimer(st.timer); } catch {}
        st.timer = null;
      }
      if (st.dirty) {
        try {
          runNow(key, true);
          flushed++;
        } catch {}
      }
    }
    recountPending();
    return flushed;
  }

  function setIntervalMs(nextMs) {
    const v = Math.max(1000, Math.floor(Number(nextMs) || DEFAULT_INTERVAL_MS));
    cfgIntervalMs = v;
    stats.intervalMs = v;
    return v;
  }

  function uninstall() {
    if (!active) return false;
    flushAll();
    active = false;
    api.active = false;
    stats.active = false;
    state.clear();
    recountPending();
    if (publishGlobal && globalThis.__vfCostThrottle === api) {
      delete globalThis.__vfCostThrottle;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    wrappedC5n,
    origC5n,
    flushAll,
    setIntervalMs,
    uninstall,
  };
  if (publishGlobal) globalThis.__vfCostThrottle = api;
  return api;
}

module.exports = { createCostThrottle, VERSION, DEFAULT_INTERVAL_MS };
