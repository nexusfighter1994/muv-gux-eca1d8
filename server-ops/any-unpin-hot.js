(() => {
  'use strict';
  // any-unpin-hot (2026-12-15): the unpin of abort-any-relay.cjs version 2 for a process that still runs version 1.
  // Wraps AbortSignal.any from outside. Node keeps every composite with a timeout input in an internal set from the
  // moment it is made; one nobody listens to stays there after it was aborted and keeps its caller's data alive.
  // Adding and removing one listener is Node's own way out of that set.
  // Off: globalThis.__vfAnyUnpin.off()
  const AS = globalThis.AbortSignal;
  const desc = Object.getOwnPropertyDescriptor(AS, 'any');
  const prev = desc && desc.value;
  if (typeof prev !== 'function') return 'AbortSignal.any not found: nothing done';
  if (prev.__vfAnyUnpinHot) return 'already installed';
  const api = prev.__vfAnyRelay;
  if (!api || !api.symbols || !api.symbols.timeout || !api.symbols.sources) return 'relay version 1 not found: nothing done';
  if (api.stats && 'unpinned' in api.stats) return 'the relay already unpins (version 2): nothing done';
  const symbols = api.symbols;
  const stats = { version: 'hot-1', installedAt: new Date().toISOString(), calls: 0, unpinned: 0, timeoutsUnpinned: 0, unpinErrors: 0, lastUnpinError: null };
  const state = { unpin: true };
  const unpinListener = function vfAnyUnpin() {};
  function toggle(signal) {
    signal.addEventListener('abort', unpinListener);
    signal.removeEventListener('abort', unpinListener);
  }
  function unpin(signals, result) {
    let pinned = false;
    if (Array.isArray(signals)) {
      for (let i = 0; i < signals.length; i++) {
        const signal = signals[i];
        if (signal === null || typeof signal !== 'object' || signal[symbols.timeout] !== true) continue;
        pinned = true;
        if (signal.aborted) { toggle(signal); stats.timeoutsUnpinned += 1; }
      }
    } else {
      const sources = result[symbols.sources];
      if (sources) for (const ref of sources) { const root = ref.deref(); if (root !== undefined && root[symbols.timeout] === true) { pinned = true; break; } }
    }
    if (pinned && !result.aborted) { toggle(result); stats.unpinned += 1; }
  }
  const any = function any(signals) {
    const result = prev.call(this, signals);
    stats.calls += 1;
    if (state.unpin) {
      try { unpin(signals, result); }
      catch (error) {
        stats.unpinErrors += 1;
        stats.lastUnpinError = String((error && error.stack) || error).slice(0, 400);
        if (stats.unpinErrors >= 20) state.unpin = false;
      }
    }
    return result;
  };
  const handle = { stats, state, off() { state.unpin = false; if (AS.any === any) { Object.defineProperty(AS, 'any', desc); return 'off, the function before is back'; } return 'off (not outermost, left in place)'; } };
  Object.defineProperty(any, '__vfAnyRelay', { value: api });
  Object.defineProperty(any, '__vfAnyUnpinHot', { value: handle });
  Object.defineProperty(AS, 'any', { ...desc, value: any });
  globalThis.__vfAnyUnpin = handle;
  return 'installed over relay version ' + (api.VERSION || '?');
})()
