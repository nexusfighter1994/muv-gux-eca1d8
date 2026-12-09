'use strict';
// vf-custom:scheduler-stats-cache-v1 (2026-11-29)
// scheduler.stats(jobId) walks every lane and filters ALL waiters twice per lane (queuedForJob, queuedAhead by
// priority string) plus the Home/SigLIP/motion wrappers on top. Every open progress stream in the browser calls it
// on every scheduler "slots" event. With ~9,000 waiters that was 46 % of the API main thread (V8 CPU profile
// 29.11. 12:58Z, after the Home-queue drain fix) - the website made itself slow while it was open.
// All ten callers only display or report the numbers (SSE "slots", progress snapshot, settings/diagnostics/debug
// routes, the "waiting for RAM" status text), so one result per job id is reused for ttlMs.
// Knob, read at most once per second: /data/runtime/vf-stats-cache.json {"enabled":true,"ttlMs":1000} (ttlMs 100-10000).
// Undo without restart: globalThis.__vfStatsCache.restore() or {"enabled":false}.
const fs = require('node:fs');
const FILE = '/data/runtime/vf-stats-cache.json';
const DEFAULTS = Object.freeze({ enabled: true, ttlMs: 1000 });

function createKnobReader({ file = FILE, now = Date.now, read = p => fs.readFileSync(p, 'utf8') } = {}) {
  let at = -Infinity, value = { ...DEFAULTS };
  return () => {
    const t = now();
    if (t - at < 1000 && t >= at) return value;
    at = t; value = { ...DEFAULTS };
    try {
      const raw = JSON.parse(read(file));
      if (raw && raw.enabled === false) value.enabled = false;
      const ttl = Number(raw && raw.ttlMs);
      if (Number.isFinite(ttl) && ttl >= 100 && ttl <= 10000) value.ttlMs = ttl;
    } catch { /* defaults */ }
    return value;
  };
}

// One level deep: callers may add keys to the result or to a lane entry without touching the cached copy.
function cloneStats(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const entry = value[key];
    out[key] = entry && typeof entry === 'object' && !Array.isArray(entry) ? { ...entry } : entry;
  }
  return out;
}

function install(scheduler, { now = Date.now, knob = createKnobReader({ now }), publishGlobal = true, maxEntries = 200 } = {}) {
  if (!scheduler || typeof scheduler.stats !== 'function') throw new TypeError('scheduler.stats required');
  if (scheduler.stats.__vfStatsCache) return scheduler.stats.__vfStatsCache;
  const inner = scheduler.stats, cache = new Map();
  const counters = { version: 'scheduler-stats-cache-v1', installedAt: new Date(now()).toISOString(), hits: 0, misses: 0,
    passThrough: 0, errors: 0 };
  const wrapped = function (...args) {
    const cfg = knob();
    const key = args.length === 0 || args[0] == null ? '' : (typeof args[0] === 'string' && args.length === 1 ? args[0] : null);
    if (!cfg.enabled || key === null) { counters.passThrough++; return inner.apply(this, args); }
    const t = now(), hit = cache.get(key);
    if (hit && t - hit.at < cfg.ttlMs && t >= hit.at) { counters.hits++; return cloneStats(hit.value); }
    const value = inner.apply(this, args);
    counters.misses++;
    if (!value || typeof value !== 'object' || typeof value.then === 'function') return value;
    cache.set(key, { at: t, value });
    if (cache.size > maxEntries) for (const [k, v] of cache) { if (t - v.at >= cfg.ttlMs || cache.size > maxEntries) cache.delete(k); if (cache.size <= maxEntries / 2) break; }
    return cloneStats(value);
  };
  const handle = { counters, size: () => cache.size, clear: () => cache.clear(),
    restore() { if (scheduler.stats !== wrapped) return false; scheduler.stats = inner; cache.clear();
      if (publishGlobal && globalThis.__vfStatsCache === handle) delete globalThis.__vfStatsCache; return true; } };
  wrapped.__vfStatsCache = handle;
  scheduler.stats = wrapped;
  if (publishGlobal) globalThis.__vfStatsCache = handle;
  return handle;
}

module.exports = { install, cloneStats, createKnobReader, FILE, DEFAULTS };
