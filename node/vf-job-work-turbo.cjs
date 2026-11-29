'use strict';
// Live zero-restart AbortSignal O(1) multiplexer + kDependantSignals GC-cleanup coalescer
// for vidforge.job-work (H15 v2 / vf-job-work-turbo-v2).
//
// Problem 1 (EventTarget O(N^2) listener walk):
//   Every search task registered via C_t() -> uLe() attaches an "abort" listener onto the job's
//   shared AbortController.signal. Because search tasks rarely satisfy v6r("search", m), a long
//   video accumulates 1,000..37,000+ "abort" listeners on ONE AbortSignal. Node's EventTarget
//   addEventListener walks a singly-linked list of ALL listeners for duplicate checking (~8.3% V8 CPU).
//
// Problem 2 (Node v22 AbortSignal.any() O(N^2) FinalizationRegistry cleanup storm):
//   Node's node:internal/abort_controller:89-99 registers EVERY AbortSignal.any([jobSignal, ...])
//   in dependantSignalsCleanupRegistry. When M=500 short-lived composed signals are GC'd together,
//   the registry calls signal[kDependantSignals].forEach(...) M times in a row on the same Set of
//   K=1,000..2,000 live WeakRefs (M*K = ~1M deref() iterations synchronously on main thread ->
//   ~8.1% V8 CPU + ~470 ms stalls!).
//
// Fix (100% reversible, zero container restarts):
//   Layer A: O(1) Map "abort" listener multiplexer on job.controller.signal (standard public APIs).
//   Layer B: Coalesce signal[kDependantSignals].forEach on non-aborted job signals within a short
//            250ms window (first cleanup deletes ALL dead WeakRefs; the next 499 redundant calls in
//            the same GC batch return in O(1)). When sig.aborted === true (abort cascade at L444),
//            forEach ALWAYS executes immediately without coalescing.
//   Supports both full install() (Layer A + B) and additive installDepCleanOnly() (Layer B only,
//   for zero-disruption live upgrade on top of already-running H15 v1 with 13k+ active listeners).

const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');
const DEFAULT_DEP_CLEAN_COALESCE_MS = 250;

function isSimpleAbortListener(type, listener, options) {
  if (type !== 'abort') return false;
  if (typeof listener !== 'function' && (typeof listener !== 'object' || listener === null)) return false;
  if (options === undefined || options === null || options === false) return true;
  if (typeof options === 'boolean') return !options;
  if (typeof options === 'object') {
    if (options.capture) return false;
    if (options.signal) return false;
    return true;
  }
  return false;
}

function findDependantSignalsSymbol(sig) {
  if (!sig || typeof sig !== 'object') return null;
  const syms = Object.getOwnPropertySymbols(sig);
  for (let i = 0; i < syms.length; i++) {
    if (String(syms[i]) === 'Symbol(kDependantSignals)') return syms[i];
  }
  return null;
}

function createDepCleanManager({ depCleanCoalesceMs = DEFAULT_DEP_CLEAN_COALESCE_MS, now = Date.now, stats }) {
  let active = true;
  let cachedSym = null;
  const wrappedSets = new Map(); // depSet -> { depSet, wrappedFn }

  function tryWrapSignalDepSet(sig) {
    if (!active || !sig || typeof sig !== 'object') return false;
    if (!cachedSym) cachedSym = findDependantSignalsSymbol(sig);
    if (!cachedSym) return false;
    const depSet = sig[cachedSym];
    if (!depSet || typeof depSet !== 'object' || typeof depSet.forEach !== 'function') return false;
    if (wrappedSets.has(depSet)) return false;
    if (!Object.isExtensible(depSet)) return false;

    const origForEach = depSet.forEach;
    let lastCleanMs = -Infinity;

    const wrappedFn = function vfDepSignalsForEach(cb, thisArg) {
      // NEVER skip when signal is aborted (abortSignal L444 cascade must ALWAYS run!) or uninstalled.
      if (!active || sig.aborted) {
        stats.depAbortPassThrough++;
        return origForEach.call(this, cb, thisArg);
      }
      const t = now();
      if (t - lastCleanMs < depCleanCoalesceMs && t >= lastCleanMs) {
        stats.depCleanCoalesced++;
        return;
      }
      lastCleanMs = t;
      stats.depCleanExecuted++;
      return origForEach.call(this, cb, thisArg);
    };

    try {
      Object.defineProperty(depSet, 'forEach', {
        configurable: true,
        writable: true,
        enumerable: false,
        value: wrappedFn,
      });
    } catch {
      return false;
    }

    wrappedSets.set(depSet, { depSet, wrappedFn });
    stats.depSetsWrapped++;
    return true;
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    for (const { depSet, wrappedFn } of wrappedSets.values()) {
      try {
        if (depSet.forEach === wrappedFn) delete depSet.forEach;
      } catch {}
    }
    wrappedSets.clear();
    return true;
  }

  return { tryWrapSignalDepSet, uninstall, isWrapped: (sig) => !!(cachedSym && sig?.[cachedSym] && wrappedSets.has(sig[cachedSym])) };
}

// Additive zero-disruption live upgrade when H15 v1 is already running with thousands of listeners.
function installDepCleanOnly({
  jobWork = globalThis[JOB_WORK_SYMBOL],
  depCleanCoalesceMs = DEFAULT_DEP_CLEAN_COALESCE_MS,
  now = Date.now,
  scanIntervalMs = 5000,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfJobWorkDepClean?.active) {
    return globalThis.__vfJobWorkDepClean;
  }

  let active = true;
  const stats = {
    version: 'vf-job-work-depclean-v1',
    installedAt: new Date().toISOString(),
    depCleanCoalesceMs,
    depSetsWrapped: 0,
    depCleanExecuted: 0,
    depCleanCoalesced: 0,
    depAbortPassThrough: 0,
  };

  const depMgr = createDepCleanManager({ depCleanCoalesceMs, now, stats });
  const jobsMap = jobWork && jobWork.jobs && typeof jobWork.jobs.values === 'function' ? jobWork.jobs : null;

  function scanAll() {
    if (!active || !jobsMap) return 0;
    let added = 0;
    for (const job of jobsMap.values()) {
      if (job?.controller?.signal && depMgr.tryWrapSignalDepSet(job.controller.signal)) added++;
    }
    return added;
  }

  scanAll();
  const timer = scanIntervalMs > 0 ? setInterval(scanAll, scanIntervalMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    if (timer) clearInterval(timer);
    depMgr.uninstall();
    if (publishGlobal && globalThis.__vfJobWorkDepClean === api) {
      delete globalThis.__vfJobWorkDepClean;
    }
    return true;
  }

  const api = { active: true, stats, scanAll, tryWrapSignalDepSet: depMgr.tryWrapSignalDepSet, uninstall };
  if (publishGlobal) globalThis.__vfJobWorkDepClean = api;
  return api;
}

function install({
  jobWork = globalThis[JOB_WORK_SYMBOL],
  depCleanCoalesceMs = DEFAULT_DEP_CLEAN_COALESCE_MS,
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfJobWorkTurbo?.active) {
    return globalThis.__vfJobWorkTurbo;
  }

  let active = true;
  const stats = {
    version: 'vf-job-work-turbo-v2',
    installedAt: new Date().toISOString(),
    depCleanCoalesceMs,
    signalsWrapped: 0,
    addsFast: 0,
    addsDeduped: 0,
    addsPassThrough: 0,
    removesFast: 0,
    removesFallback: 0,
    abortsDispatched: 0,
    listenersInvoked: 0,
    listenerErrors: 0,
    activeFastListeners: 0,
    depSetsWrapped: 0,
    depCleanExecuted: 0,
    depCleanCoalesced: 0,
    depAbortPassThrough: 0,
  };

  const depMgr = createDepCleanManager({ depCleanCoalesceMs, now, stats });
  const wrappedSignals = new Map();
  const origProtoAdd = AbortSignal.prototype.addEventListener;
  const origProtoRemove = AbortSignal.prototype.removeEventListener;

  function wrapSignal(sig) {
    if (!active || !sig || typeof sig.addEventListener !== 'function') return false;
    depMgr.tryWrapSignalDepSet(sig);
    if (wrappedSignals.has(sig)) return false;

    const origAdd = Object.prototype.hasOwnProperty.call(sig, 'addEventListener')
      ? sig.addEventListener
      : origProtoAdd;
    const origRemove = Object.prototype.hasOwnProperty.call(sig, 'removeEventListener')
      ? sig.removeEventListener
      : origProtoRemove;
    const hadOwnAdd = Object.prototype.hasOwnProperty.call(sig, 'addEventListener');
    const hadOwnRemove = Object.prototype.hasOwnProperty.call(sig, 'removeEventListener');

    const abortMap = new Map();
    let muxAttached = false;
    let depChecked = depMgr.isWrapped(sig);

    const dispatchAll = function vfJobWorkAbortMux(ev) {
      muxAttached = false;
      if (abortMap.size === 0) return;
      stats.abortsDispatched++;
      const entries = [...abortMap.values()];
      stats.activeFastListeners -= abortMap.size;
      abortMap.clear();
      for (let i = 0; i < entries.length; i++) {
        const fn = entries[i].listener;
        stats.listenersInvoked++;
        try {
          if (typeof fn === 'function') fn.call(sig, ev);
          else if (fn && typeof fn.handleEvent === 'function') fn.handleEvent(ev);
        } catch {
          stats.listenerErrors++;
        }
      }
    };

    const fastAdd = function vfJobWorkAddEventListener(type, listener, options) {
      if (active && !depChecked) {
        if (depMgr.tryWrapSignalDepSet(this)) depChecked = true;
      }
      if (!active || !isSimpleAbortListener(type, listener, options)) {
        stats.addsPassThrough++;
        return origAdd.call(this, type, listener, options);
      }
      if (abortMap.has(listener)) {
        stats.addsDeduped++;
        return;
      }
      const once = !!(options && typeof options === 'object' && options.once);
      abortMap.set(listener, { listener, once });
      stats.addsFast++;
      stats.activeFastListeners++;
      if (!muxAttached && !this.aborted) {
        muxAttached = true;
        origAdd.call(this, 'abort', dispatchAll, { once: true });
      }
    };

    const fastRemove = function vfJobWorkRemoveEventListener(type, listener, options) {
      if (!active || !isSimpleAbortListener(type, listener, options)) {
        return origRemove.call(this, type, listener, options);
      }
      if (abortMap.delete(listener)) {
        stats.removesFast++;
        stats.activeFastListeners--;
        return;
      }
      stats.removesFallback++;
      return origRemove.call(this, type, listener, options);
    };

    sig.addEventListener = fastAdd;
    sig.removeEventListener = fastRemove;

    wrappedSignals.set(sig, {
      sig,
      abortMap,
      dispatchAll,
      origAdd,
      origRemove,
      hadOwnAdd,
      hadOwnRemove,
      fastAdd,
      fastRemove,
      isMuxAttached: () => muxAttached,
      clearMux: () => { muxAttached = false; },
    });
    stats.signalsWrapped++;
    return true;
  }

  function wrapJob(job) {
    if (job && job.controller && job.controller.signal) {
      wrapSignal(job.controller.signal);
    }
  }

  let origJobsSet = null;
  let origJobsDelete = null;
  const jobsMap = jobWork && jobWork.jobs && typeof jobWork.jobs.set === 'function' ? jobWork.jobs : null;

  if (jobsMap) {
    for (const job of jobsMap.values()) {
      wrapJob(job);
    }
    origJobsSet = jobsMap.set;
    origJobsDelete = jobsMap.delete;

    jobsMap.set = function vfJobWorkJobsSet(jobId, job) {
      if (active) wrapJob(job);
      return origJobsSet.call(this, jobId, job);
    };

    jobsMap.delete = function vfJobWorkJobsDelete(jobId) {
      const existing = this.get(jobId);
      const res = origJobsDelete.call(this, jobId);
      if (existing && existing.controller && existing.controller.signal) {
        const st = wrappedSignals.get(existing.controller.signal);
        if (st && st.abortMap.size === 0) {
          wrappedSignals.delete(existing.controller.signal);
        }
      }
      return res;
    };
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;

    if (jobsMap) {
      if (origJobsSet) delete jobsMap.set;
      if (origJobsDelete) delete jobsMap.delete;
    }

    depMgr.uninstall();

    for (const st of wrappedSignals.values()) {
      const { sig, abortMap, dispatchAll, origAdd, origRemove, hadOwnAdd, hadOwnRemove, fastAdd, fastRemove } = st;
      if (sig.addEventListener === fastAdd) {
        if (hadOwnAdd) sig.addEventListener = origAdd;
        else delete sig.addEventListener;
      }
      if (sig.removeEventListener === fastRemove) {
        if (hadOwnRemove) sig.removeEventListener = origRemove;
        else delete sig.removeEventListener;
      }
      if (st.isMuxAttached()) {
        try { origRemove.call(sig, 'abort', dispatchAll); } catch {}
        st.clearMux();
      }
      if (!sig.aborted && abortMap.size > 0) {
        for (const entry of abortMap.values()) {
          try {
            origAdd.call(sig, 'abort', entry.listener, entry.once ? { once: true } : undefined);
          } catch {}
        }
      }
      stats.activeFastListeners -= abortMap.size;
      abortMap.clear();
    }
    wrappedSignals.clear();

    if (publishGlobal && globalThis.__vfJobWorkTurbo === api) {
      delete globalThis.__vfJobWorkTurbo;
    }
    return true;
  }

  const api = { active: true, stats, wrapSignal, uninstall };
  if (publishGlobal) globalThis.__vfJobWorkTurbo = api;
  return api;
}

module.exports = {
  install,
  installDepCleanOnly,
  isSimpleAbortListener,
  findDependantSignalsSymbol,
  DEFAULT_DEP_CLEAN_COALESCE_MS,
  JOB_WORK_SYMBOL,
};
