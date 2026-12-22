'use strict';
// Live zero-restart SQLite hot-patch for VidForge (better-sqlite3).
// SAFETY: Never memoizes Database.prototype.prepare() because Statement.prototype.pluck(),
// .raw(), and .expand() mutate Statement objects in place. Only hooks Statement.prototype.run
// and Statement.prototype.get + applies WAL-safe PRAGMAs once on vidforge.db.

const HEARTBEAT_SQL = "UPDATE operation_checkpoints SET updated_at = ? WHERE id = ? AND status = 'running'";
const SETTINGS_GET_SQL = 'SELECT value_json FROM app_settings WHERE key = ?';
const HEARTBEAT_MAP_MAX = 10000;
const SETTINGS_CACHE_MAX = 256;

function normalizeSql(sql) {
  return typeof sql === 'string' ? sql.replace(/\s+/g, ' ').trim() : '';
}

function mentionsAppSettings(sql) {
  if (typeof sql !== 'string' || sql.length < 12) return false;
  if (sql.includes('app_settings')) return true;
  if (sql.includes('APP_SETTINGS')) return true;
  return /app_settings/i.test(sql);
}

function extractHeartbeatId(args) {
  if (args.length === 2) return args[1];
  if (args.length === 1 && Array.isArray(args[0]) && args[0].length === 2) return args[0][1];
  return undefined;
}

function isPlainSettingsRow(row) {
  return row !== null && typeof row === 'object' && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, 'value_json');
}

function install({
  Database,
  // 2026-12-20: 10 s -> 30 s. ~460 running operations wrote 46 heartbeats/s (~6 % of the API main thread); the app's
  // chunkRender stall check (cjo) waits minutes without progress, so 30 s is safe. Live: api.setHeartbeatThrottleMs(ms).
  heartbeatThrottleMs: heartbeatThrottleInit = 30000,
  settingsTtlMs = 1000,
  now = Date.now,
  dbNameSuffix = 'vidforge.db',
} = {}) {
  if (globalThis.__vfSqliteTurbo?.active) return globalThis.__vfSqliteTurbo;
  let heartbeatThrottleMs = heartbeatThrottleInit;
  if (typeof Database !== 'function') {
    throw new TypeError('vf-sqlite-turbo install requires better-sqlite3 Database constructor');
  }

  const tmpDb = new Database(':memory:');
  let StatementProto;
  try {
    const sampleStmt = tmpDb.prepare('SELECT 1');
    StatementProto = Object.getPrototypeOf(sampleStmt);
  } finally {
    tmpDb.close();
  }

  const origRun = StatementProto.run;
  const origGet = StatementProto.get;

  let active = true;
  let pragmasApplied = false;
  let applyingPragmas = false;

  const heartbeatByDb = new WeakMap();
  const settingsByDb = new WeakMap();

  const stats = {
    pragmasApplied: false,
    pragmasBefore: null,
    pragmasAfter: null,
    pragmaErrors: 0,
    lastPragmaError: null,
    throttledHeartbeats: 0,
    passedHeartbeats: 0,
    settingsCacheHits: 0,
    settingsCacheMisses: 0,
    settingsCacheInvalidations: 0,
    heartbeatThrottleMs,
    settingsTtlMs,
    installedAt: new Date().toISOString(),
  };

  function getMap(weakMap, db) {
    let m = weakMap.get(db);
    if (!m) {
      m = new Map();
      weakMap.set(db, m);
    }
    return m;
  }

  function clearSettingsCache(db) {
    const cache = db ? settingsByDb.get(db) : null;
    if (cache && cache.size > 0) cache.clear();
    stats.settingsCacheInvalidations++;
  }

  function pruneHeartbeats(map, t) {
    for (const [k, ts] of map) {
      if (t - ts < 0 || t - ts >= heartbeatThrottleMs) map.delete(k);
    }
    if (map.size > HEARTBEAT_MAP_MAX) {
      const overflow = map.size - Math.floor(HEARTBEAT_MAP_MAX / 2);
      let dropped = 0;
      for (const k of map.keys()) {
        map.delete(k);
        if (++dropped >= overflow) break;
      }
    }
  }

  function maybeApplyPragmas(db) {
    if (pragmasApplied || applyingPragmas || !db) return;
    const name = typeof db.name === 'string' ? db.name : '';
    if (!name || !name.endsWith(dbNameSuffix)) return;
    if (db.inTransaction) return;
    applyingPragmas = true;
    try {
      const before = {
        synchronous: db.pragma('synchronous', { simple: true }),
        cache_size: db.pragma('cache_size', { simple: true }),
        temp_store: db.pragma('temp_store', { simple: true }),
        journal_size_limit: db.pragma('journal_size_limit', { simple: true }),
        mmap_size: db.pragma('mmap_size', { simple: true }),
        journal_mode: db.pragma('journal_mode', { simple: true }),
      };
      db.pragma('synchronous = NORMAL');
      db.pragma('cache_size = -131072');
      db.pragma('temp_store = 2');
      db.pragma('journal_size_limit = 67108864');
      db.pragma('mmap_size = 268435456');
      const after = {
        synchronous: db.pragma('synchronous', { simple: true }),
        cache_size: db.pragma('cache_size', { simple: true }),
        temp_store: db.pragma('temp_store', { simple: true }),
        journal_size_limit: db.pragma('journal_size_limit', { simple: true }),
        mmap_size: db.pragma('mmap_size', { simple: true }),
        journal_mode: db.pragma('journal_mode', { simple: true }),
      };
      stats.pragmasBefore = before;
      stats.pragmasAfter = after;
      stats.pragmasApplied = true;
      pragmasApplied = true;
    } catch (err) {
      stats.pragmaErrors++;
      stats.lastPragmaError = String(err?.message || err).slice(0, 200);
    } finally {
      applyingPragmas = false;
    }
  }

  function handleHeartbeat(stmt, db, args) {
    const id = extractHeartbeatId(args);
    if (id === undefined || id === null || !db) return origRun.apply(stmt, args);
    const t = now();
    const hbMap = getMap(heartbeatByDb, db);
    const last = hbMap.get(id);
    if (last !== undefined && t - last >= 0 && t - last < heartbeatThrottleMs) {
      stats.throttledHeartbeats++;
      return { changes: 0, lastInsertRowid: 0 };
    }
    const res = origRun.apply(stmt, args);
    hbMap.set(id, t);
    if (hbMap.size > HEARTBEAT_MAP_MAX) pruneHeartbeats(hbMap, t);
    stats.passedHeartbeats++;
    return res;
  }

  function handleSettingsGet(stmt, db, args) {
    const key = args[0];
    const t = now();
    const cache = getMap(settingsByDb, db);
    const entry = cache.get(key);
    if (entry && t - entry.at >= 0 && t - entry.at < settingsTtlMs) {
      stats.settingsCacheHits++;
      return entry.row === undefined ? undefined : { ...entry.row };
    }
    stats.settingsCacheMisses++;
    const row = origGet.apply(stmt, args);
    if (row === undefined || isPlainSettingsRow(row)) {
      if (cache.size >= SETTINGS_CACHE_MAX) {
        for (const [k, v] of cache) {
          if (t - v.at < 0 || t - v.at >= settingsTtlMs) cache.delete(k);
        }
        if (cache.size >= SETTINGS_CACHE_MAX) cache.clear();
      }
      cache.set(key, { at: t, row: row === undefined ? undefined : { ...row } });
    }
    return row;
  }

  StatementProto.run = function vfTurboRun(...args) {
    const db = this.database;
    if (!pragmasApplied && !applyingPragmas) maybeApplyPragmas(db);
    const src = this.source;

    // Zero-alloc O(1) fast path for exact heartbeat SQL (~5,000+ calls/sec).
    if (heartbeatThrottleMs > 0 && src === HEARTBEAT_SQL) {
      return handleHeartbeat(this, db, args);
    }

    if (mentionsAppSettings(src)) {
      try {
        return origRun.apply(this, args);
      } finally {
        clearSettingsCache(db);
      }
    }

    if (
      heartbeatThrottleMs > 0 &&
      typeof src === 'string' &&
      src.includes('operation_checkpoints') &&
      src.includes('updated_at') &&
      normalizeSql(src) === HEARTBEAT_SQL
    ) {
      return handleHeartbeat(this, db, args);
    }

    return origRun.apply(this, args);
  };

  StatementProto.get = function vfTurboGet(...args) {
    const db = this.database;
    if (!pragmasApplied && !applyingPragmas) maybeApplyPragmas(db);
    const src = this.source;

    // Zero-alloc O(1) fast path for exact qjr() app_settings SQL.
    if (settingsTtlMs > 0 && src === SETTINGS_GET_SQL && args.length === 1 && typeof args[0] === 'string' && db) {
      return handleSettingsGet(this, db, args);
    }

    if (mentionsAppSettings(src)) {
      if (!this.readonly) {
        try {
          return origGet.apply(this, args);
        } finally {
          clearSettingsCache(db);
        }
      }
      if (
        settingsTtlMs > 0 &&
        args.length === 1 &&
        typeof args[0] === 'string' &&
        normalizeSql(src) === SETTINGS_GET_SQL &&
        db
      ) {
        return handleSettingsGet(this, db, args);
      }
    }

    return origGet.apply(this, args);
  };

  function uninstall() {
    if (!active) return false;
    StatementProto.run = origRun;
    StatementProto.get = origGet;
    active = false;
    api.active = false;
    if (globalThis.__vfSqliteTurbo === api) delete globalThis.__vfSqliteTurbo;
    return true;
  }

  function clearCaches(db) {
    if (db) {
      settingsByDb.get(db)?.clear();
      heartbeatByDb.get(db)?.clear();
    }
  }

  function setHeartbeatThrottleMs(ms) {
    const v = Number(ms);
    if (!Number.isFinite(v) || v < 0 || v > 120000) throw new RangeError('heartbeat throttle must be 0..120000 ms');
    heartbeatThrottleMs = v;
    stats.heartbeatThrottleMs = v;
    return v;
  }

  const api = { active: true, stats, uninstall, clearCaches, setHeartbeatThrottleMs };
  globalThis.__vfSqliteTurbo = api;
  return api;
}

module.exports = { install, HEARTBEAT_SQL, SETTINGS_GET_SQL, HEARTBEAT_MAP_MAX, normalizeSql };
