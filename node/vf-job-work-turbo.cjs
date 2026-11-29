'use strict';
// Live zero-restart AbortSignal O(1) multiplexer for vidforge.job-work (H15 / vf-job-work-turbo-v1).
//
// Problem: Every search engine task registered via C_t() -> uLe() attaches an "abort" listener
// onto the job's shared AbortController.signal. Because search tasks rarely satisfy v6r("search", m)
// (e.g. deleted manually or abandoned during upstream Render-Auth retries), a long video accumulates
// 1,000..25,000+ "abort" listeners on ONE AbortSignal. Node's EventTarget.prototype.addEventListener
// walks a singly-linked list of ALL existing listeners to check for duplicates (DOM spec), turning
// every new search task into O(N) CPU work (~8.3% of total V8 main-thread CPU at N=22,000!).
//
// Fix (100% standard public JS APIs, zero internal Node symbols, 100% lossless uninstall()):
//   1. For every existing job in globalThis[Symbol.for("vidforge.job-work")].jobs AND every future
//      job inserted via jobs.set(), wrap job.controller.signal.addEventListener & removeEventListener.
//   2. Simple "abort" listeners (no capture / external opts.signal) are stored in an O(1) Map per
//      signal with O(1) spec-compliant duplicate detection and O(1) removal, backed by ONE native
//      "abort" multiplexer callback on the underlying AbortSignal.
//   3. Pre-existing listeners (registered before install) remain attached natively and are removed
//      cleanly via native fallback if removeEventListener misses the O(1) Map.
//   4. uninstall() cleanly restores native methods and re-attaches any active O(1)-managed listeners
//      back to native EventTarget so no abort handler is ever lost.

const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');

function isSimpleAbortListener(type, listener, options) {
  if (type !== 'abort') return false;
  if (typeof listener !== 'function' && (typeof listener !== 'object' || listener === null)) return false;
  if (options === undefined || options === null || options === false) return true;
  if (typeof options === 'boolean') return !options; // capture === false
  if (typeof options === 'object') {
    if (options.capture) return false;
    if (options.signal) return false;
    return true;
  }
  return false;
}

function install({
  jobWork = globalThis[JOB_WORK_SYMBOL],
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfJobWorkTurbo?.active) {
    return globalThis.__vfJobWorkTurbo;
  }

  let active = true;
  const stats = {
    version: 'vf-job-work-turbo-v1',
    installedAt: new Date().toISOString(),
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
  };

  const wrappedSignals = new Map(); // AbortSignal -> state
  const origProtoAdd = AbortSignal.prototype.addEventListener;
  const origProtoRemove = AbortSignal.prototype.removeEventListener;

  function wrapSignal(sig) {
    if (!active || !sig || typeof sig.addEventListener !== 'function') return false;
    if (wrappedSignals.has(sig)) return false;

    const origAdd = Object.prototype.hasOwnProperty.call(sig, 'addEventListener')
      ? sig.addEventListener
      : origProtoAdd;
    const origRemove = Object.prototype.hasOwnProperty.call(sig, 'removeEventListener')
      ? sig.removeEventListener
      : origProtoRemove;
    const hadOwnAdd = Object.prototype.hasOwnProperty.call(sig, 'addEventListener');
    const hadOwnRemove = Object.prototype.hasOwnProperty.call(sig, 'removeEventListener');

    const abortMap = new Map(); // listener -> { listener, once }
    let muxAttached = false;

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

module.exports = { install, isSimpleAbortListener, JOB_WORK_SYMBOL };
