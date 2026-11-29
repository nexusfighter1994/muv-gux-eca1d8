'use strict';
// Live zero-restart O(1) scheduler lane.waiters.includes() accelerator (H11).
// Problem: stock O5i(lane) -> hbe(lane, waiter) checks `lane.waiters.includes(waiter)` for every
// waiter whose checkAbort closure is unique. Under high queue depth (e.g. 4,062 ffmpeg waiters +
// 1,864 siglip waiters + 646 animationSegment waiters across 7-8 jobs, each waiter having its own
// checkAbort closure), O5i() performs N*(N-1)/2 = >10M linear array comparisons on EVERY ck() pump
// (>30% of all Node.js main-thread CPU -> 3-4.4s event-loop stalls -> :8000 Recv-Q=273 unhealthy).
// Fix: attach an exact ref-counted Map shadow index to each lane.waiters Array instance (own
// non-enumerable overrides only; Array.prototype is never touched) plus a lane.waiters setter so
// `lane.waiters = lane.waiters.filter(...)` reassignments stay indexed. 100% SameValueZero exact,
// self-healing on direct length mutations, and fully reversible via uninstall().

const MARK = Symbol('vfWaitersFast');
const origIncludes = Array.prototype.includes;
const origIndexOf = Array.prototype.indexOf;
const origPush = Array.prototype.push;
const origPop = Array.prototype.pop;
const origShift = Array.prototype.shift;
const origUnshift = Array.prototype.unshift;
const origSplice = Array.prototype.splice;

const OVERRIDDEN_METHODS = ['includes', 'indexOf', 'push', 'pop', 'shift', 'unshift', 'splice'];

function enhanceArray(arr, stats) {
  if (!Array.isArray(arr)) return arr;
  if (arr[MARK]) return arr;

  const counts = new Map();
  let trackedLen = 0;

  function add(val) {
    counts.set(val, (counts.get(val) || 0) + 1);
  }

  function del(val) {
    const n = counts.get(val);
    if (n === undefined) return;
    if (n <= 1) counts.delete(val);
    else counts.set(val, n - 1);
  }

  function rebuild() {
    counts.clear();
    for (let i = 0; i < arr.length; i++) {
      add(arr[i]);
    }
    trackedLen = arr.length;
    if (stats) stats.rebuilds++;
  }

  rebuild();

  const def = (name, fn) => {
    Object.defineProperty(arr, name, {
      value: fn,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  };

  def('includes', function vfFastIncludes(value, fromIndex) {
    if (fromIndex !== undefined && fromIndex !== 0) {
      return origIncludes.call(this, value, fromIndex);
    }
    if (this.length !== trackedLen) rebuild();
    if (stats) stats.fastIncludes++;
    return counts.has(value);
  });

  def('indexOf', function vfFastIndexOf(value, fromIndex) {
    if (fromIndex === undefined || fromIndex === 0) {
      if (this.length !== trackedLen) rebuild();
      if (!counts.has(value)) {
        if (stats) stats.fastIndexOfMiss++;
        return -1;
      }
    }
    return origIndexOf.call(this, value, fromIndex);
  });

  def('push', function vfFastPush(...items) {
    if (this.length !== trackedLen) rebuild();
    const res = origPush.apply(this, items);
    for (let i = 0; i < items.length; i++) add(items[i]);
    trackedLen = this.length;
    return res;
  });

  def('unshift', function vfFastUnshift(...items) {
    if (this.length !== trackedLen) rebuild();
    const res = origUnshift.apply(this, items);
    for (let i = 0; i < items.length; i++) add(items[i]);
    trackedLen = this.length;
    return res;
  });

  def('pop', function vfFastPop() {
    if (this.length !== trackedLen) rebuild();
    if (this.length === 0) return undefined;
    const v = origPop.call(this);
    del(v);
    trackedLen = this.length;
    return v;
  });

  def('shift', function vfFastShift() {
    if (this.length !== trackedLen) rebuild();
    if (this.length === 0) return undefined;
    const v = origShift.call(this);
    del(v);
    trackedLen = this.length;
    return v;
  });

  def('splice', function vfFastSplice(...args) {
    if (this.length !== trackedLen) rebuild();
    const removed = origSplice.apply(this, args);
    for (let i = 0; i < removed.length; i++) del(removed[i]);
    for (let i = 2; i < args.length; i++) add(args[i]);
    trackedLen = this.length;
    return removed;
  });

  Object.defineProperty(arr, MARK, {
    value: {
      counts,
      restore() {
        for (const m of OVERRIDDEN_METHODS) {
          delete arr[m];
        }
        delete arr[MARK];
      },
    },
    writable: false,
    configurable: true,
    enumerable: false,
  });

  if (stats) stats.arraysEnhanced++;
  return arr;
}

function install(lanes, { publishGlobal = true } = {}) {
  if (!(lanes instanceof Map)) {
    throw new TypeError('vf-waiters-fast install requires a lanes Map');
  }
  if (publishGlobal && globalThis.__vfWaitersFast?.active) {
    globalThis.__vfWaitersFast.attachAll(lanes);
    return globalThis.__vfWaitersFast;
  }

  let active = true;
  const attachedLanes = new Set();
  const stats = {
    version: 'vf-waiters-fast-v1',
    installedAt: new Date().toISOString(),
    lanesAttached: 0,
    arraysEnhanced: 0,
    reassignments: 0,
    rebuilds: 0,
    fastIncludes: 0,
    fastIndexOfMiss: 0,
  };

  function attachLane(lane) {
    if (!active || !lane || typeof lane !== 'object' || attachedLanes.has(lane)) return false;
    if (!Array.isArray(lane.waiters)) return false;
    let current = enhanceArray(lane.waiters, stats);
    Object.defineProperty(lane, 'waiters', {
      configurable: true,
      enumerable: true,
      get() { return current; },
      set(next) {
        stats.reassignments++;
        current = active ? enhanceArray(next, stats) : next;
      },
    });
    attachedLanes.add(lane);
    stats.lanesAttached = attachedLanes.size;
    return true;
  }

  function attachAll(map = lanes) {
    if (!active || !(map instanceof Map)) return 0;
    let added = 0;
    for (const lane of map.values()) {
      if (attachLane(lane)) added++;
    }
    return added;
  }

  attachAll(lanes);

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    for (const lane of attachedLanes) {
      const arr = lane.waiters;
      if (arr && arr[MARK]) {
        arr[MARK].restore();
      }
      Object.defineProperty(lane, 'waiters', {
        value: arr,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    attachedLanes.clear();
    stats.lanesAttached = 0;
    if (publishGlobal && globalThis.__vfWaitersFast === api) {
      delete globalThis.__vfWaitersFast;
    }
    return true;
  }

  const api = { active: true, stats, attachLane, attachAll, uninstall };
  if (publishGlobal) globalThis.__vfWaitersFast = api;
  return api;
}

module.exports = { install, enhanceArray, MARK };
