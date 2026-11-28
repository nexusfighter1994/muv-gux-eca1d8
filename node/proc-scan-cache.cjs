'use strict';
// Shared /proc snapshot for the native render memory sampler (W5t).
// 2026-11-28 (S1 async stale-while-revalidate):
// - pss(pid): 15 s TTL, NEVER calls fs.readFileSync('/proc/<pid>/smaps_rollup') on the
//   main thread. Returns cached bytes on fresh/stale hits or null on cold miss (native Kno
//   falls back to rssByPid), while refreshing async via fs.promises.readFile (deduped via
//   inFlight Set, capped at maxConcurrentPss=8 concurrent reads).
// - table(): 2 s TTL, does at most one initial sync seed when cache is empty so callers
//   never see null on boot, then refreshes async in background while returning cached table.
const fs = require('node:fs');

const PAGE_BYTES = 4096;
const PSS_CACHE_MAX = 2048;
const DEFAULT_TABLE_TTL_MS = 2000;
const DEFAULT_PSS_TTL_MS = 15000;
const DEFAULT_MAX_CONCURRENT_PSS = 8;
const TABLE_READ_CONCURRENCY = 16;

function parseStat(name, stat) {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(' ');
  const ppid = Number(fields[1]), rssPages = Number(fields[21]);
  if (!Number.isFinite(ppid) || !Number.isFinite(rssPages)) return null;
  return { pid: Number(name), ppid, rssBytes: rssPages * PAGE_BYTES };
}

function parsePss(text) {
  const match = text.match(/^Pss:\s+(\d+)\s+kB/m);
  const kb = Number(match?.[1]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

function readProcTable(fsImpl = fs) {
  let names;
  try { names = fsImpl.readdirSync('/proc'); } catch { return null; }
  const out = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try { stat = fsImpl.readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    const row = parseStat(name, stat);
    if (row) out.push(row);
  }
  return out.length > 0 ? out : null;
}

async function readProcTableAsync(fsImpl = fs) {
  const pfs = fsImpl?.promises;
  if (!pfs || typeof pfs.readdir !== 'function' || typeof pfs.readFile !== 'function') return null;
  let names;
  try { names = await pfs.readdir('/proc'); } catch { return null; }
  const pidNames = [];
  for (const name of names) {
    if (/^\d+$/.test(name)) pidNames.push(name);
  }
  if (pidNames.length === 0) return null;
  const out = [];
  let cursor = 0;
  const workers = Math.min(TABLE_READ_CONCURRENCY, pidNames.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < pidNames.length) {
      const name = pidNames[cursor++];
      try {
        const stat = await pfs.readFile(`/proc/${name}/stat`, 'utf8');
        const row = parseStat(name, stat);
        if (row) out.push(row);
      } catch { /* process exited or unreadable */ }
    }
  }));
  return out.length > 0 ? out : null;
}

function readPss(pid, fsImpl = fs) {
  try { return parsePss(fsImpl.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')); } catch { return null; }
}

async function readPssAsync(pid, fsImpl = fs) {
  const pfs = fsImpl?.promises;
  if (!pfs || typeof pfs.readFile !== 'function') return null;
  try { return parsePss(await pfs.readFile(`/proc/${pid}/smaps_rollup`, 'utf8')); } catch { return null; }
}

function createProcScan({
  ttlMs = DEFAULT_TABLE_TTL_MS,
  pssTtlMs = DEFAULT_PSS_TTL_MS,
  maxConcurrentPss = DEFAULT_MAX_CONCURRENT_PSS,
  now = Date.now,
  fsImpl = fs,
} = {}) {
  const stats = { scans: 0, hits: 0, staleHits: 0, syncSeeds: 0, asyncScans: 0, asyncErrors: 0 };
  const pssStats = { reads: 0, hits: 0, staleHits: 0, misses: 0, deduped: 0, capped: 0, asyncDone: 0, asyncErrors: 0 };
  const pssAt = new Map();
  const pssInFlight = new Set();
  const pendingPromises = new Set();
  let at = -Infinity, value = null;
  let tableInFlight = false;

  const fresh = (entry, t) => t - entry[0] >= 0 && t - entry[0] < pssTtlMs;

  function track(promise) {
    pendingPromises.add(promise);
    promise.finally(() => pendingPromises.delete(promise));
    return promise;
  }

  function schedulePssRefresh(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (pssInFlight.has(pid)) { pssStats.deduped++; return; }
    if (pssInFlight.size >= maxConcurrentPss) { pssStats.capped++; return; }
    if (typeof fsImpl?.promises?.readFile !== 'function') return;

    pssInFlight.add(pid);
    pssStats.reads++;
    const p = readPssAsync(pid, fsImpl).then((bytes) => {
      const doneAt = now();
      if (bytes == null) {
        pssAt.delete(pid);
        pssStats.asyncErrors++;
        return;
      }
      if (pssAt.size >= PSS_CACHE_MAX) {
        for (const [key, entry] of pssAt) if (!fresh(entry, doneAt)) pssAt.delete(key);
        if (pssAt.size >= PSS_CACHE_MAX) pssAt.clear();
      }
      pssAt.set(pid, [doneAt, bytes]);
      pssStats.asyncDone++;
    }, () => {
      pssAt.delete(pid);
      pssStats.asyncErrors++;
    }).finally(() => {
      pssInFlight.delete(pid);
    });
    track(p);
  }

  function scheduleTableRefresh() {
    if (tableInFlight) return;
    if (typeof fsImpl?.promises?.readdir !== 'function' || typeof fsImpl?.promises?.readFile !== 'function') return;
    tableInFlight = true;
    stats.scans++;
    const p = readProcTableAsync(fsImpl).then((rows) => {
      if (rows) {
        value = rows;
        at = now();
        stats.asyncScans++;
      } else {
        at = now();
        stats.asyncErrors++;
      }
    }, () => {
      at = now();
      stats.asyncErrors++;
    }).finally(() => {
      tableInFlight = false;
    });
    track(p);
  }

  function pss(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const t = now();
    const hit = pssAt.get(pid);
    if (hit && fresh(hit, t)) { pssStats.hits++; return hit[1]; }
    schedulePssRefresh(pid);
    if (hit) { pssStats.staleHits++; return hit[1]; }
    pssStats.misses++;
    return null;
  }

  function table() {
    const t = now();
    if (value && t - at >= 0 && t - at < ttlMs) { stats.hits++; return value; }
    if (value === null) {
      stats.scans++;
      stats.syncSeeds++;
      value = readProcTable(fsImpl);
      at = t;
      return value;
    }
    stats.staleHits++;
    scheduleTableRefresh();
    return value;
  }

  async function flush() {
    while (pendingPromises.size > 0) await Promise.allSettled([...pendingPromises]);
  }

  return {
    table, pss, stats, pssStats,
    pssCacheSize: () => pssAt.size,
    pssInFlightSize: () => pssInFlight.size,
    isTableInFlight: () => tableInFlight,
    flush,
  };
}

const shared = createProcScan();
if (!globalThis.__vfProcScan) globalThis.__vfProcScan = shared;

module.exports = {
  createProcScan, readProcTable, readProcTableAsync, readPss, readPssAsync,
  PAGE_BYTES, PSS_CACHE_MAX, DEFAULT_TABLE_TTL_MS, DEFAULT_PSS_TTL_MS, DEFAULT_MAX_CONCURRENT_PSS,
  procScanTable: () => shared.table(), procScanPss: pid => shared.pss(pid), shared,
};
