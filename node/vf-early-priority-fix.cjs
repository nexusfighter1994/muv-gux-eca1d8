'use strict';
// Live zero-restart early-stage priority & audio-ffmpeg headroom guard (vf-early-priority-fix-v1).
//
// Root cause (2026-11-29):
// 1. home-queue.mjs submits Home-PC fallback retries (ffmpegHomeFallback / ffmpegHomeTrimFallback /
//    ffmpegHomeNormalizeFallback) onto the ffmpeg lane with `interactive: true` (priority === "").
//    Because "" sorts before Tier-0 ("0|...") and Tier-1 ("1|...") early-stage jobs, late-stage
//    chunkRender videos (Tier-4 "4|...") jump to index 0 of ffmpeg.waiters ahead of every early-stage
//    video's Normalizing audio / Transcribing voiceover (silenceDetect, trimBatch, probeDuration).
// 2. When memory headroom is tight (e.g. predictedSlotMb=2768 MB for ffmpegHomeFallback vs
//    app_budget/live_headroom), B5i("ffmpeg") checks only waiters of the head job (d.jobId) and
//    breaks on memoryBlocked=true, starving all 9 early-stage videos indefinitely (10-15+ min).
// 3. Even once early-stage audio ffmpeg ops reach index 0, the native memory gate estimates them
//    using the learned 1080p video-transcode peak (~1592 MB) and blocks them on live_headroom
//    (18.9 GB churned short-slot pendingMb) despite >20 GB real MemAvailable.
//
// Fix (100% reversible via uninstall(), zero core index.mjs edits, zero restart):
// 1. When earlyPhasePriority === true, demote Home-fallback waiters belonging to non-early jobs
//    (priority not starting with "0|" or "1|") from "" to "1~|" + jobPriority so they sort
//    strictly AFTER Tier-0/Tier-1 early-stage jobs and strictly BEFORE Tier-2/3/4 regular work.
//    Runs on install(), inside jobPriority.tick(), and immediately before every ffmpeg.waiters.sort().
// 2. Wrap the scheduler memory gate (via scheduler.getMemoryGate/setMemoryGate) so early-stage
//    (0| / 1|) audio ffmpeg requests (lane==='ffmpeg', key==='ffmpeg', !opKey) that are refused
//    ONLY for live_headroom or app_budget (never kernel memory pressure) are admitted while real
//    MemAvailable >= Math.max(floorMb, hardFloorMb, 8192) + 512 MB.

const fs = require('node:fs');
const { schedulingSettings } = require('./scheduling-settings.cjs');

const VERSION = 'vf-early-priority-fix-v1';
const HEADROOM_FILE = '/data/runtime/vf-real-headroom.json';
const HOME_FALLBACK_KEYS = new Set([
  'ffmpegHomeFallback',
  'ffmpegHomeTrimFallback',
  'ffmpegHomeNormalizeFallback',
]);
const EARLY_AUDIO_HEADROOM_BUFFER_MB = 512;
const DEFAULT_FLOOR_MB = 9216;
const DEFAULT_HARD_FLOOR_MB = 8192;
const MIN_SAFETY_FLOOR_MB = 8192;
const MEMINFO_TTL_MS = 250;
const SETTINGS_TTL_MS = 1000;
const SORT_MARK = Symbol('vfEarlyPrioritySort');
const origSort = Array.prototype.sort;

function isEarlyPriority(priority) {
  return (
    typeof priority === 'string' &&
    (priority.startsWith('0|') || priority.startsWith('1|'))
  );
}

function isLateJobPriority(priority) {
  return typeof priority === 'string' && priority !== '' && !isEarlyPriority(priority);
}

function demotedPriorityFor(jobPriority) {
  return `1~|${jobPriority}`;
}

function readMemAvailableMb(read = () => fs.readFileSync('/proc/meminfo', 'utf8')) {
  try {
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(read());
    return m ? Number(m[1]) / 1024 : NaN;
  } catch {
    return NaN;
  }
}

function createMemAvailableReader({
  ttlMs = MEMINFO_TTL_MS,
  now = Date.now,
  read = () => fs.readFileSync('/proc/meminfo', 'utf8'),
} = {}) {
  let cachedAt = -Infinity;
  let cachedVal = NaN;
  return () => {
    const at = now();
    if (ttlMs > 0 && at >= cachedAt && at - cachedAt < ttlMs) return cachedVal;
    cachedAt = at;
    cachedVal = readMemAvailableMb(read);
    return cachedVal;
  };
}

function createHeadroomSettingsReader({
  file = HEADROOM_FILE,
  now = Date.now,
  read = (p) => fs.readFileSync(p, 'utf8'),
} = {}) {
  let checkedAt = -Infinity;
  let value = {
    enabled: true,
    floorMb: DEFAULT_FLOOR_MB,
    hardFloorMb: DEFAULT_HARD_FLOOR_MB,
  };
  return () => {
    const at = now();
    if (at >= checkedAt && at - checkedAt < SETTINGS_TTL_MS) return value;
    checkedAt = at;
    let raw = null;
    try {
      raw = JSON.parse(read(file));
    } catch {
      raw = null;
    }
    const floor = Number(raw?.floorMb);
    const hard = Number(raw?.hardFloorMb);
    value = {
      enabled: raw?.enabled !== false,
      floorMb: Number.isFinite(floor) && floor >= 4096 && floor <= 65536 ? floor : DEFAULT_FLOOR_MB,
      hardFloorMb: Number.isFinite(hard) && hard >= 1024 && hard <= 32768 ? hard : DEFAULT_HARD_FLOOR_MB,
    };
    return value;
  };
}

function keepProps(target, source) {
  for (const name of Object.getOwnPropertyNames(source)) {
    if (name === 'length' || name === 'name' || name === 'prototype') continue;
    if (Object.prototype.hasOwnProperty.call(target, name)) continue;
    try {
      target[name] = source[name];
    } catch {}
  }
  return target;
}

function install({
  getJobs,
  getLanes,
  wake = () => {},
  getMemoryGate = null,
  setMemoryGate = null,
  jobPriority = null,
  settings = schedulingSettings,
  headroomSettings = createHeadroomSettingsReader(),
  available = createMemAvailableReader(),
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (typeof getJobs !== 'function' || typeof getLanes !== 'function') {
    throw new TypeError('vf-early-priority-fix requires getJobs and getLanes functions');
  }

  if (publishGlobal && globalThis.__vfEarlyPriorityFix?.active) {
    return globalThis.__vfEarlyPriorityFix;
  }

  let active = true;
  const demotedWaiters = new WeakSet();
  const hookedArrays = new Set();

  const stats = {
    version: VERSION,
    installedAt: new Date(now()).toISOString(),
    demoted: 0,
    restored: 0,
    sortIntercepts: 0,
    gatePassed: 0,
    gateDeferred: 0,
    gatePassThrough: 0,
    lastDemoteAt: null,
    lastGatePassAt: null,
    lastGateJobId: null,
    lastGateFreeMb: null,
    lastGateReason: null,
  };

  function normalizeWaiterArray(waiters, jobs, early) {
    if (!Array.isArray(waiters) || waiters.length === 0) return 0;
    let changed = 0;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (!w || typeof w !== 'object') continue;
      if (!HOME_FALLBACK_KEYS.has(w.resourceKey)) continue;
      if (early) {
        const jobPrio = jobs instanceof Map ? jobs.get(w.jobId)?.priority : null;
        if (isLateJobPriority(jobPrio)) {
          const target = demotedPriorityFor(jobPrio);
          if (w.priority === '' || (demotedWaiters.has(w) && w.priority !== target)) {
            w.priority = target;
            demotedWaiters.add(w);
            stats.demoted++;
            stats.lastDemoteAt = new Date(now()).toISOString();
            changed++;
          }
        } else if (demotedWaiters.has(w)) {
          // Job transitioned back to early phase: restore interactive priority.
          w.priority = '';
          demotedWaiters.delete(w);
          stats.restored++;
          changed++;
        }
      } else if (demotedWaiters.has(w)) {
        w.priority = '';
        demotedWaiters.delete(w);
        stats.restored++;
        changed++;
      }
    }
    return changed;
  }

  function attachSortHook(arr) {
    if (!Array.isArray(arr) || arr[SORT_MARK]) return;
    const prevSort = Object.prototype.hasOwnProperty.call(arr, 'sort') ? arr.sort : null;
    const baseSort = prevSort || origSort;
    const wrappedSort = function vfEarlyPrioritySort(...args) {
      if (active) {
        try {
          const early = settings()?.earlyPhasePriority === true;
          const jobs = getJobs();
          stats.sortIntercepts++;
          normalizeWaiterArray(this, jobs, early);
        } catch {}
      }
      return baseSort.apply(this, args);
    };
    Object.defineProperty(arr, 'sort', {
      value: wrappedSort,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    Object.defineProperty(arr, SORT_MARK, {
      value: { wrappedSort, prevSort },
      writable: true,
      configurable: true,
      enumerable: false,
    });
    hookedArrays.add(arr);
  }

  function detachSortHook(arr) {
    const meta = arr && arr[SORT_MARK];
    if (!meta) return;
    if (arr.sort === meta.wrappedSort) {
      if (meta.prevSort) {
        Object.defineProperty(arr, 'sort', {
          value: meta.prevSort,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      } else {
        delete arr.sort;
      }
    }
    delete arr[SORT_MARK];
  }

  function normalizeAll() {
    if (!active) return 0;
    const jobs = getJobs();
    const lanes = getLanes();
    if (!(jobs instanceof Map) || !(lanes instanceof Map)) return 0;
    const early = settings()?.earlyPhasePriority === true;
    let changed = 0;
    for (const [laneName, lane] of lanes) {
      if (!lane || !Array.isArray(lane.waiters)) continue;
      if (laneName === 'ffmpeg') attachSortHook(lane.waiters);
      changed += normalizeWaiterArray(lane.waiters, jobs, early);
    }
    return changed;
  }

  // Wrap jobPriority.tick so periodic priority ticks keep sort hooks & demotions synced.
  let origTick = null;
  let wrappedTick = null;
  if (jobPriority && typeof jobPriority.tick === 'function') {
    origTick = jobPriority.tick;
    wrappedTick = function vfEarlyPriorityTick(...args) {
      const res = origTick.apply(this, args);
      if (active) {
        try {
          const changed = normalizeAll();
          if (changed > 0) {
            const p = wake();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          }
        } catch {}
      }
      return res;
    };
    jobPriority.tick = wrappedTick;
  }

  // Wrap scheduler memory gate so early-stage audio ffmpeg ops (0| / 1|) are never starved by
  // live_headroom (churned 15s pendingMb) or app_budget (v9 zombie recentMb) while real RAM
  // stays safely above user's configured floor + buffer.
  let origGate = null;
  let wrappedGate = null;
  if (typeof getMemoryGate === 'function' && typeof setMemoryGate === 'function') {
    const currentGate = getMemoryGate();
    if (typeof currentGate === 'function' && currentGate.__vfEarlyPriorityGate !== VERSION) {
      origGate = currentGate;
      const evaluate = (request, result) => {
        if (!active) return result;
        if (result === true || result?.allowed !== false) return result;
        const reason = result?.wait?.reasonKey;
        if (reason !== 'live_headroom' && reason !== 'app_budget') return result;
        if (
          !request ||
          request.lane !== 'ffmpeg' ||
          request.key !== 'ffmpeg' ||
          request.opKey
        ) {
          stats.gatePassThrough++;
          return result;
        }
        if (settings()?.earlyPhasePriority !== true) {
          stats.gatePassThrough++;
          return result;
        }
        const jobs = getJobs();
        const jobPrio = jobs instanceof Map ? jobs.get(request.jobId)?.priority : null;
        if (!isEarlyPriority(jobPrio)) {
          stats.gatePassThrough++;
          return result;
        }
        const hr = headroomSettings();
        const floor = Number(hr?.floorMb);
        const hard = Number(hr?.hardFloorMb);
        const minFreeMb =
          Math.max(
            Number.isFinite(floor) ? floor : DEFAULT_FLOOR_MB,
            Number.isFinite(hard) ? hard : DEFAULT_HARD_FLOOR_MB,
            MIN_SAFETY_FLOOR_MB
          ) + EARLY_AUDIO_HEADROOM_BUFFER_MB;
        const realFreeMb = Number(available());
        if (Number.isFinite(realFreeMb) && realFreeMb >= minFreeMb) {
          stats.gatePassed++;
          stats.lastGatePassAt = new Date(now()).toISOString();
          stats.lastGateJobId = String(request.jobId || '').slice(0, 8);
          stats.lastGateFreeMb = Math.round(realFreeMb);
          stats.lastGateReason = reason;
          return { allowed: true };
        }
        stats.gateDeferred++;
        stats.lastGateFreeMb = Number.isFinite(realFreeMb) ? Math.round(realFreeMb) : null;
        stats.lastGateReason = reason;
        return result;
      };

      wrappedGate = function vfEarlyPriorityGate(request, ...rest) {
        const res = origGate.call(this, request, ...rest);
        if (res && typeof res.then === 'function') {
          return Promise.resolve(res).then((val) => evaluate(request, val));
        }
        return evaluate(request, res);
      };
      wrappedGate.__vfEarlyPriorityGate = VERSION;
      wrappedGate.__vfInnerGate = origGate;
      keepProps(wrappedGate, origGate);
      setMemoryGate(wrappedGate);
    }
  }

  // Apply immediately & wake scheduler.
  const initialChanged = normalizeAll();
  try {
    const p = wake();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;

    // Restore any demoted waiters back to "".
    try {
      const lanes = getLanes();
      if (lanes instanceof Map) {
        for (const lane of lanes.values()) {
          if (!lane || !Array.isArray(lane.waiters)) continue;
          for (const w of lane.waiters) {
            if (w && demotedWaiters.has(w)) {
              w.priority = '';
              demotedWaiters.delete(w);
              stats.restored++;
            }
          }
        }
      }
    } catch {}

    for (const arr of hookedArrays) {
      try {
        detachSortHook(arr);
      } catch {}
    }
    hookedArrays.clear();

    if (jobPriority && wrappedTick && jobPriority.tick === wrappedTick) {
      jobPriority.tick = origTick;
    }

    if (
      typeof getMemoryGate === 'function' &&
      typeof setMemoryGate === 'function' &&
      wrappedGate &&
      getMemoryGate() === wrappedGate
    ) {
      setMemoryGate(origGate);
    }

    if (publishGlobal && globalThis.__vfEarlyPriorityFix === api) {
      delete globalThis.__vfEarlyPriorityFix;
    }
    return true;
  }

  const api = {
    active: true,
    version: VERSION,
    initialChanged,
    stats,
    normalizeAll,
    uninstall,
  };

  if (publishGlobal) {
    globalThis.__vfEarlyPriorityFix = api;
  }
  return api;
}

module.exports = {
  install,
  isEarlyPriority,
  isLateJobPriority,
  demotedPriorityFor,
  readMemAvailableMb,
  createMemAvailableReader,
  createHeadroomSettingsReader,
  HOME_FALLBACK_KEYS,
  EARLY_AUDIO_HEADROOM_BUFFER_MB,
  VERSION,
};
