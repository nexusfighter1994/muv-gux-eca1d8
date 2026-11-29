'use strict';
// Live zero-restart ETA timing query cache for Obc(jobId) (H19).
// Problem: Obc(jobId) runs `SELECT provider, segment_type, wall_seconds, content_seconds, segment_id
// FROM provider_call_timings WHERE job_id = ? AND segment_type IS NOT NULL AND outcome = 'succeeded'`
// synchronously on every SSE progress snapshot / ahead-job ETA recompute (~1/sec).
// On large jobs (e.g. db3aa71f with 131k-161k rows in a 5.07M-row table), each call materializes
// 131k JS row objects + 262k floats + 2x 131k sorts (~250-650ms CPU + ~45 MB/s garbage), driving
// 55-77% V8 Major GC (flags=40, 2.0-2.4s pauses), >160% PID 21 CPU, and Docker /api/health timeouts.
// Fix (100% pure read-only cache, synchronous, zero timers/ALS, 100% reversible via uninstall()):
//   Cache Obc(jobId)'s returned read-only Map per jobId for ttlMs (default 30s) with bounded LRU.

const VERSION = 'vf-eta-cache-v1';
const DEFAULT_TTL_MS = 30000;
const DEFAULT_MAX_ENTRIES = 128;

function createEtaCache({
  origObc,
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (typeof origObc !== 'function') {
    throw new TypeError('vf-eta-cache requires origObc function');
  }

  let active = true;
  const cfg = {
    ttlMs: Number.isFinite(ttlMs) && ttlMs >= 0 ? Math.floor(ttlMs) : DEFAULT_TTL_MS,
    maxEntries: Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES,
  };

  const cache = new Map(); // jobId -> { at, value }

  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    ttlMs: cfg.ttlMs,
    maxEntries: cfg.maxEntries,
    hits: 0,
    misses: 0,
    evictions: 0,
    errors: 0,
    computeMs: 0,
    lastComputeMs: 0,
    maxComputeMs: 0,
    lastJobId: null,
    get size() {
      return cache.size;
    },
  };

  function wrappedObc(jobId) {
    if (!active || cfg.ttlMs <= 0) {
      return origObc(jobId);
    }
    const key = String(jobId ?? '');
    const t = now();
    const hit = cache.get(key);
    if (hit && (t - hit.at) < cfg.ttlMs) {
      stats.hits++;
      // Refresh LRU position
      cache.delete(key);
      cache.set(key, hit);
      return hit.value;
    }

    stats.misses++;
    stats.lastJobId = key.slice(0, 8);
    const t0 = now();
    let value;
    try {
      value = origObc(jobId);
    } catch (err) {
      stats.errors++;
      throw err;
    }
    const dt = Math.max(0, now() - t0);
    stats.computeMs += dt;
    stats.lastComputeMs = dt;
    if (dt > stats.maxComputeMs) stats.maxComputeMs = dt;

    cache.delete(key);
    cache.set(key, { at: t, value });
    while (cache.size > cfg.maxEntries) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
      stats.evictions++;
    }
    return value;
  }

  function setConfig(next = {}) {
    if (Number.isFinite(next.ttlMs) && next.ttlMs >= 0) {
      cfg.ttlMs = Math.floor(next.ttlMs);
      stats.ttlMs = cfg.ttlMs;
    }
    if (Number.isFinite(next.maxEntries) && next.maxEntries >= 1) {
      cfg.maxEntries = Math.floor(next.maxEntries);
      stats.maxEntries = cfg.maxEntries;
      while (cache.size > cfg.maxEntries) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
        stats.evictions++;
      }
    }
    return { ...cfg };
  }

  function clear() {
    const n = cache.size;
    cache.clear();
    return n;
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    cache.clear();
    if (publishGlobal && globalThis.__vfEtaCache === api) {
      delete globalThis.__vfEtaCache;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    wrappedObc,
    origObc,
    setConfig,
    clear,
    uninstall,
  };
  if (publishGlobal) globalThis.__vfEtaCache = api;
  return api;
}

module.exports = {
  createEtaCache,
  VERSION,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_ENTRIES,
};
