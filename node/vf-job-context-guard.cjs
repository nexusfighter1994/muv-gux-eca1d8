'use strict';
// vf-custom:vf-job-context-guard-v1 (2026-11-29)
// Guards globalThis[Symbol.for('vidforge.job-work')].context.getStore() against stale/ghost
// AsyncLocalStorage contexts leaked from already-finished/unregistered/superseded jobs
// (e.g., via setTimeout in Y7s / dispatchQueuedJobs / scheduler coalescing).
//
// Invariant:
//   - For any active registered job (including while legitimately aborting via g6r/C5e before
//     Q5i/m6r unregisters it), jobWork.jobs.get(store.jobId) === store.job -> passed through unchanged.
//   - For any non-job context (store.jobId == null) -> passed through unchanged.
//   - Only when store.jobId is a non-empty string AND jobWork.jobs.get(store.jobId) !== store.job
//     (the job was already unregistered by m6r or replaced by a fresh retry in h6r) is the leaked
//     ghost store suppressed (returns undefined), preventing a dead job's aborted AbortSignal from
//     poisoning unrelated running jobs (uRa ffprobe checkpoint validation, imageSearch, etc.).
//
// 100% reversible via globalThis.__vfJobContextGuard.uninstall().

const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');
const VERSION = 'vf-job-context-guard-v1';

function install({ jobWork = globalThis[JOB_WORK_SYMBOL], publishGlobal = true } = {}) {
  if (publishGlobal && globalThis.__vfJobContextGuard?.active) {
    return globalThis.__vfJobContextGuard;
  }
  const ctx = jobWork?.context;
  const jobs = jobWork?.jobs;
  if (!ctx || typeof ctx.getStore !== 'function' || !jobs || typeof jobs.get !== 'function') {
    return null;
  }

  let active = true;
  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    ghostStoresBlocked: 0,
    ghostAbortedBlocked: 0,
    byGhostJobId: {},
    lastBlockedJobId: null,
    lastBlockedAt: null,
  };

  const origGetStore = ctx.getStore;
  const hadOwnGetStore = Object.prototype.hasOwnProperty.call(ctx, 'getStore');

  const wrappedGetStore = function vfJobContextGuardGetStore() {
    const store = origGetStore.call(this);
    if (!active || !store || typeof store !== 'object') return store;
    const jobId = store.jobId;
    if (typeof jobId === 'string' && jobId.length > 0 && jobs.get(jobId) !== store.job) {
      stats.ghostStoresBlocked++;
      if (store.signal?.aborted) stats.ghostAbortedBlocked++;
      const shortId = jobId.slice(0, 8);
      if (stats.byGhostJobId[shortId] !== undefined || Object.keys(stats.byGhostJobId).length < 32) {
        stats.byGhostJobId[shortId] = (stats.byGhostJobId[shortId] || 0) + 1;
      }
      stats.lastBlockedJobId = shortId;
      stats.lastBlockedAt = new Date().toISOString();
      return undefined;
    }
    return store;
  };

  ctx.getStore = wrappedGetStore;

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    if (ctx.getStore === wrappedGetStore) {
      if (hadOwnGetStore) ctx.getStore = origGetStore;
      else delete ctx.getStore;
    }
    if (publishGlobal && globalThis.__vfJobContextGuard === api) {
      delete globalThis.__vfJobContextGuard;
    }
    return true;
  }

  const api = { active: true, stats, uninstall };
  if (publishGlobal) globalThis.__vfJobContextGuard = api;
  return api;
}

module.exports = { install, VERSION, JOB_WORK_SYMBOL };
