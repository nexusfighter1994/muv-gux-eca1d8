'use strict';
// Keeps AbortSignal.any() cheap on long-lived source signals (2026-11-30).
//
// Node (measured on v22.23.5) ties every composite signal directly to its source signals:
//   - each any() call leaves a finalization-registry entry (about 177 bytes) that lives as long as the SOURCE lives.
//     With a job signal that lives for hours and is used in every request of that job, millions of entries pile up.
//     They form a linked list the garbage collector has to walk one by one in every full collection (about 1 ms of
//     pause per 1,000 entries), and when the source finally dies they are cleaned up in one long block.
//   - when a composite is collected, Node walks the WHOLE set of composites that depend on the same source
//     (thousands of queued tasks) to drop the dead one: 16 % of the API main thread in bursts.
//
// The fix keeps Node's own any() and only changes what a composite is tied to: a source that is used often gets
// small relay signals (plain AbortController signals that abort when the source aborts, through ONE listener on the
// source). Each relay takes a handful of composites and is let go as soon as none of them is alive any more, so
// nothing accumulates on the long-lived source and every cleanup walk is a few entries long.
// Sources that are used rarely, timeout signals and everything unusual go to Node's function untouched.
//
// Version 2 (2026-12-15, API memory leak, owner: "finde das problem und fixe es"): unpin.
// Node 22.23.5 puts every composite that has a timeout signal among its direct inputs into an internal set
// (gcPersistentSignals) the moment it is made, and takes it out again only when an 'abort' listener is removed from
// it or when all its sources are gone. A composite nobody listens to (one that is only handed on to the next any()
// call, or only polled) therefore stays in that set for good once it was aborted, as long as one source lives.
// Such a composite keeps its abort reason, and the AbortError that controller.abort() makes still carries its
// unformatted stack: the functions that were running, with everything they hold (search rounds, the contact-sheet
// images of the AI checks). Measured on the live API after 6.7 h: 96,225 such composites, heap +80 MB/h.
// Rebuilt in a throwaway process: 30 of 30 kept, with the unpin 0 of 30.
// The unpin adds and removes one listener right after any() returns. That is Node's own way out of the set; from
// then on the composite is treated like one without a timeout input: kept while somebody listens, free otherwise.
// The timeout signal itself stays where Node put it, so the timeout still fires.
// Off at runtime: AbortSignal.any.__vfAnyRelay.state.unpin = false. At start: knob {"unpin": false}.
const VERSION = 2;

function positiveInt(value, fallback) { const n = Number(value); return Number.isInteger(n) && n > 0 ? n : fallback; }

function discoverSymbols(AS, AC, native) {
  const find = (object, name) => Object.getOwnPropertySymbols(object).find(symbol => symbol.description === name) || null;
  const source = new AC().signal;
  const composite = native.call(AS, [source]);
  const timeoutSignal = AS.timeout(2147483647);
  const symbols = { composite: find(composite, 'kComposite'), sources: find(composite, 'kSourceSignals'), dependants: find(source, 'kDependantSignals'), timeout: find(timeoutSignal, 'kTimeout') };
  for (const [name, symbol] of Object.entries(symbols)) if (!symbol) throw new Error('internal field not found: ' + name);
  // Node's internal sets have a null prototype chain end (no "instanceof Set"), so they are checked by shape.
  const only = set => {
    if (!set || set.size !== 1 || typeof set.forEach !== 'function' || typeof set[Symbol.iterator] !== 'function') return undefined;
    for (const ref of set) return ref && typeof ref.deref === 'function' ? ref.deref() : undefined;
    return undefined;
  };
  if (composite[symbols.composite] !== true || source[symbols.composite] !== false) throw new Error('composite flag reads differently than expected');
  if (only(composite[symbols.sources]) !== source) throw new Error('source set reads differently than expected');
  if (only(source[symbols.dependants]) !== composite) throw new Error('dependants set reads differently than expected');
  if (timeoutSignal[symbols.timeout] !== true || source[symbols.timeout] === true) throw new Error('timeout flag reads differently than expected');
  return symbols;
}

function install(options = {}) {
  const AS = options.AbortSignal || globalThis.AbortSignal;
  const AC = options.AbortController || globalThis.AbortController;
  const desc = Object.getOwnPropertyDescriptor(AS, 'any');
  if (!desc || typeof desc.value !== 'function') throw new Error('AbortSignal.any not found');
  if (desc.value.__vfAnyRelay) return desc.value.__vfAnyRelay;
  const native = desc.value;
  const symbols = discoverSymbols(AS, AC, native);
  const HOT_AFTER = positiveInt(options.hotAfter, 32);   // a source used in more any() calls than this gets relays
  const ROTATE = positiveInt(options.rotate, 8);         // composites per relay
  const MAX_ERRORS = positiveInt(options.maxErrors, 20); // after this many internal errors everything goes native again
  const stats = { version: VERSION, installedAt: new Date().toISOString(), hotAfter: HOT_AFTER, rotate: ROTATE, calls: 0, native: 0, relayed: 0,
    hubs: 0, relays: 0, detached: 0, sweeps: 0, hubAborts: 0, relayAborts: 0, errors: 0, lastError: null,
    unpinned: 0, timeoutsUnpinned: 0, unpinErrors: 0, lastUnpinError: null };
  const state = { enabled: options.enabled !== false, unpin: options.unpin !== false };
  const rootState = new WeakMap();  // source signal -> { uses, hub }
  const relayOf = new WeakMap();    // relay signal -> relay record

  function fail(error) {
    stats.errors += 1;
    stats.lastError = String((error && error.stack) || error).slice(0, 400);
    if (stats.errors >= MAX_ERRORS) state.enabled = false;
  }

  function hasLiveDependant(signal) {
    const set = signal[symbols.dependants];
    if (!set || set.size === 0) return false;
    for (const ref of set) if (ref.deref() !== undefined) return true;
    return false;
  }

  // A relay is let go only when Node's own bookkeeping shows that no living composite depends on it.
  function detachIfUnused(record) {
    if (record.detached) return false;
    if (hasLiveDependant(record.signal)) return false;
    record.detached = true;
    const hub = record.hub;
    hub.relays.delete(record);
    if (hub.current === record) hub.current = null;
    stats.detached += 1;
    return true;
  }

  const registry = new FinalizationRegistry(records => {
    try { for (let i = 0; i < records.length; i++) detachIfUnused(records[i]); } catch (error) { fail(error); }
  });

  function makeHub(origin) {
    const hub = { originRef: new WeakRef(origin), relays: new Set(), current: null, sweepAt: 64, aborted: false };
    // The one listener on the long-lived source. It holds the relays; the source holds the listener.
    const listener = function onOriginAbort(event) {
      hub.aborted = true;
      stats.hubAborts += 1;
      const target = (event && event.target) || this;
      const reason = target ? target.reason : undefined;
      const list = Array.from(hub.relays);
      hub.relays.clear();
      hub.current = null;
      for (let i = 0; i < list.length; i++) {
        const record = list[i];
        record.detached = true;
        try { record.controller.abort(reason); stats.relayAborts += 1; } catch (error) { fail(error); }
      }
    };
    origin.addEventListener('abort', listener, { once: true });
    stats.hubs += 1;
    return hub;
  }

  function sweep(hub) {
    stats.sweeps += 1;
    for (const record of Array.from(hub.relays)) if (record !== hub.current) detachIfUnused(record);
    hub.sweepAt = Math.max(64, hub.relays.size * 2);
  }

  function currentRelay(hub) {
    let record = hub.current;
    if (record === null || record.count >= ROTATE) {
      if (hub.relays.size >= hub.sweepAt) sweep(hub);
      const controller = new AC();
      record = { controller, signal: controller.signal, hub, count: 0, detached: false };
      hub.relays.add(record);
      relayOf.set(record.signal, record);
      hub.current = record;
      stats.relays += 1;
    }
    return record;
  }

  function entryOf(root) {
    let entry = rootState.get(root);
    if (entry === undefined) { entry = { uses: 0, hub: null }; rootState.set(root, entry); }
    return entry;
  }

  // The signal Node's function gets in place of this source: the source itself while it is used rarely,
  // else the current relay of the source. A relay as input is replaced by the current relay of the same source.
  function mapRoot(root, used) {
    let hub;
    const own = relayOf.get(root);
    if (own !== undefined) {
      hub = own.hub;
      if (hub.aborted || hub.originRef.deref() === undefined) return root;
    } else {
      if (root[symbols.timeout] === true) return root;
      const entry = entryOf(root);
      entry.uses += 1;
      if (entry.hub === null) {
        if (entry.uses <= HOT_AFTER) return root;
        entry.hub = makeHub(root);
      }
      hub = entry.hub;
      if (hub.aborted) return root;
    }
    const record = currentRelay(hub);
    if (used.indexOf(record) === -1) { used.push(record); record.count += 1; }
    return record.signal;
  }

  function needsRelay(root) {
    if (relayOf.has(root)) return true;
    const entry = rootState.get(root);
    return entry !== undefined && (entry.hub !== null || entry.uses >= HOT_AFTER);
  }

  function push(list, signal) { if (list.indexOf(signal) === -1) list.push(signal); }

  // Returns null when Node's function should get the caller's argument unchanged.
  function plan(signals) {
    if (!Array.isArray(signals)) return null;
    const length = signals.length;
    if (length === 0) return null;
    for (let i = 0; i < length; i++) {
      const signal = signals[i];
      if (signal === null || typeof signal !== 'object' || !(symbols.composite in signal) || signal.aborted) return null;
    }
    const list = []; const used = []; let changed = false;
    for (let i = 0; i < length; i++) {
      const signal = signals[i];
      if (signal[symbols.composite] !== true) {
        const mapped = mapRoot(signal, used);
        if (mapped !== signal) changed = true;
        push(list, mapped);
        continue;
      }
      const sources = signal[symbols.sources];
      if (!sources || sources.size === 0) { push(list, signal); continue; }
      const roots = []; let timeoutRoot = false;
      for (const ref of sources) {
        const root = ref.deref();
        if (root === undefined) continue;
        if (root[symbols.timeout] === true) { timeoutRoot = true; break; }
        roots.push(root);
      }
      // A composite that carries a timeout stays as it is: handing the timeout signal over directly would make
      // Node keep it and the new composite alive until the timer fires.
      if (timeoutRoot) { push(list, signal); continue; }
      let need = false;
      for (let k = 0; k < roots.length; k++) if (needsRelay(roots[k])) { need = true; break; }
      if (!need) {
        for (let k = 0; k < roots.length; k++) entryOf(roots[k]).uses += 1;
        push(list, signal);
        continue;
      }
      for (let k = 0; k < roots.length; k++) push(list, mapRoot(roots[k], used));
      changed = true;
    }
    return changed ? { list, used } : null;
  }

  // Node's own way out of its keep-alive set: the removal of the last 'abort' listener.
  const unpinListener = function vfAnyUnpin() {};
  function toggle(signal) {
    signal.addEventListener('abort', unpinListener);
    signal.removeEventListener('abort', unpinListener);
  }

  // Takes a new composite out of Node's keep-alive set when Node put it there only because of a timeout input.
  function unpin(signals, result) {
    let pinned = false;
    if (Array.isArray(signals)) {
      for (let i = 0; i < signals.length; i++) {
        const signal = signals[i];
        if (signal === null || typeof signal !== 'object' || signal[symbols.timeout] !== true) continue;
        pinned = true;
        // Node puts a timeout input into the set again even when its timer has fired long ago; nothing takes it out.
        if (signal.aborted) { toggle(signal); stats.timeoutsUnpinned += 1; }
      }
    } else {
      // any other iterable cannot be read twice: look at what the composite hangs on
      const sources = result[symbols.sources];
      if (sources) for (const ref of sources) { const root = ref.deref(); if (root !== undefined && root[symbols.timeout] === true) { pinned = true; break; } }
    }
    if (pinned && !result.aborted) { toggle(result); stats.unpinned += 1; }
  }

  function relayedAny(self, signals) {
    if (!state.enabled) { stats.native += 1; return native.call(self, signals); }
    let planned = null;
    try { planned = plan(signals); } catch (error) { fail(error); planned = null; }
    if (planned === null) { stats.native += 1; return native.call(self, signals); }
    let result;
    try { result = native.call(self, planned.list); } catch (error) { fail(error); stats.native += 1; return native.call(self, signals); }
    if (planned.used.length > 0) { try { registry.register(result, planned.used); } catch (error) { fail(error); } }
    stats.relayed += 1;
    return result;
  }

  function any(signals) {
    stats.calls += 1;
    const result = relayedAny(this, signals);
    if (state.unpin) {
      try { unpin(signals, result); }
      catch (error) {
        stats.unpinErrors += 1;
        stats.lastUnpinError = String((error && error.stack) || error).slice(0, 400);
        if (stats.unpinErrors >= MAX_ERRORS) state.unpin = false;
      }
    }
    return result;
  }

  const api = {
    VERSION, stats, state, native, symbols,
    disable() { state.enabled = false; },
    enable() { state.enabled = true; },
    uninstall() { state.enabled = false; if (AS.any === any) Object.defineProperty(AS, 'any', desc); },
    // Read-only view for checks: what a source signal looks like right now.
    inspect(signal) {
      const entry = rootState.get(signal); const set = signal[symbols.dependants];
      return { uses: entry ? entry.uses : 0, hub: Boolean(entry && entry.hub), relays: entry && entry.hub ? entry.hub.relays.size : 0, nativeDependants: set ? set.size : 0, isRelay: relayOf.has(signal) };
    },
  };
  Object.defineProperty(any, '__vfAnyRelay', { value: api });
  Object.defineProperty(AS, 'any', { ...desc, value: any });
  return api;
}

module.exports = { VERSION, install };
