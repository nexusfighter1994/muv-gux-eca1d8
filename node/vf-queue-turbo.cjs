'use strict';
// Live zero-restart /api/queue & SB() event-loop + GC unblocker (H12 v3 / vf-queue-turbo-v2).
// Problem: with 165+ queued jobs + 11 running jobs, each GET /api/queue or /api/v1/queue calls
// SB() -> 190x bv() -> ~760 synchronous SQLite queries (workflows, job_render_permits ~24 MB,
// pipeline_jobs ~27 MB, playback_artifacts) -> 41+ MB V8 heap churn every 8s = 2.25s Major GC!
// When :8000 Recv-Q fills with timed-out CLOSE-WAIT GET /api/queue clients, Express still executes
// SB() for every dead socket (positive-feedback death spiral pinning Recv-Q at 511/511).
// Fix (3 safe layers, 100% reversible via uninstall()):
//   1. Drop already-aborted/CLOSE-WAIT (socket.readyState === 'writeOnly' || destroyed) GET requests
//      immediately before executing heavy route handlers (zero data sent to dead socket).
//   2. Short 12s per-credential (SHA-256 of Cookie + Authorization) 200-OK response cache for
//      GET /api/queue & GET /api/v1/queue (never caches unauthenticated or non-200 responses;
//      immediately cleared on any non-GET request to /api/(v1/)queue or /api/(v1/)jobs).
//   3. 60s SQLite read cache on Statement.prototype.get for the 4 hot single-key lookups called
//      190x per SB(): workflows, job_render_permits, playback_artifacts, and pipeline_jobs
//      (shallow-cloned, instant exact per-job_id invalidation on single-row writes and conservative
//      full-table invalidation on any bulk/ambiguous write).

const crypto = require('node:crypto');

const DEFAULT_HTTP_TTL_MS = 12000;
const DEFAULT_HTTP_MAX = 32;
const DEFAULT_SQL_TTL_MS = 600000;
const DEFAULT_SQL_MAX = 2048;
const MAX_CACHED_ROW_BYTES = 2 * 1024 * 1024;
// v3.3 (2026-12-14): expired rows used to stay until the same key was asked again, and the only bound was 2,048
// entries per table. One pass over all finished jobs (GET /api/v1/jobs/:id) left their steps_json twice in memory:
// 343 MB after 3 h, the only allocation site that grew in every heap snapshot. Now a sweep drops expired rows every
// 30 s and each table keeps at most this many characters, least recently used first out.
const DEFAULT_SQL_MAX_CHARS = 32 * 1024 * 1024;
const DEFAULT_SQL_SWEEP_MS = 30000;
const TOUCH_AFTER_MS = 5000;
const MAX_SQL_MATCH_CACHE = 512;

// Deterministic +-20% per-key jitter (0.80..1.20x) so hundreds of jobs loaded together
// in one /api/queue scan never expire simultaneously in a synchronized thundering herd.
function jitteredSqlTtl(baseMs, key, enableJitter) {
  if (!enableJitter || baseMs < 1000) return baseMs;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const frac = ((h >>> 0) % 401) / 1000; // 0.000 .. 0.400
  return Math.round(baseMs * (0.8 + frac));
}

const TABLE_SPECS = [
  { name: 'workflows', idCol: 'id', pattern: /\bworkflows\b/i },
  { name: 'job_render_permits', idCol: 'job_id', pattern: /\bjob_render_permits\b/i },
  { name: 'playback_artifacts', idCol: 'job_id', pattern: /\bplayback_artifacts\b/i },
  { name: 'pipeline_jobs', idCol: 'job_id', pattern: /\bpipeline_jobs\b/i },
];

const EXACT_READ_TARGETS = new Map([
  ['SELECT * FROM workflows WHERE id = ?', { table: 'workflows', bucket: 'wf_all' }],
  ['SELECT * FROM job_render_permits WHERE job_id = ?', { table: 'job_render_permits', bucket: 'jrp_all' }],
  ['SELECT status FROM playback_artifacts WHERE job_id = ?', { table: 'playback_artifacts', bucket: 'pa_status' }],
  ['SELECT * FROM pipeline_jobs WHERE job_id = ?', { table: 'pipeline_jobs', bucket: 'pj_all' }],
]);

const PIPELINE_JOBS_SELECT_RE = /^SELECT\s+(?:\*|[a-z0-9_,\s]+)\s+FROM\s+pipeline_jobs\s+WHERE\s+job_id\s*=\s*\?$/i;

function normalizeSql(sql) {
  return typeof sql === 'string' ? sql.replace(/\s+/g, ' ').trim() : '';
}

function hashCredentials(req) {
  const cookie = typeof req?.headers?.cookie === 'string' ? req.headers.cookie : '';
  const auth = typeof req?.headers?.authorization === 'string' ? req.headers.authorization : '';
  if (!cookie && !auth) return null;
  return crypto.createHash('sha256').update(cookie).update('\0').update(auth).digest('hex');
}

function isQueueGetPath(url) {
  if (typeof url !== 'string') return false;
  const pathOnly = url.split('?')[0];
  return (
    pathOnly === '/api/queue' ||
    pathOnly === '/api/queue/' ||
    pathOnly === '/api/v1/queue' ||
    pathOnly === '/api/v1/queue/'
  );
}

function isQueueMutationPath(url) {
  if (typeof url !== 'string') return false;
  const pathOnly = url.split('?')[0];
  return (
    pathOnly.startsWith('/api/queue') ||
    pathOnly.startsWith('/api/jobs') ||
    pathOnly.startsWith('/api/v1/queue') ||
    pathOnly.startsWith('/api/v1/jobs')
  );
}

function isDeadGetRequest(req, res) {
  if (!req || req.method !== 'GET') return false;
  if (req.aborted || req.destroyed || res?.destroyed || res?.writableEnded) return true;
  const sock = req.socket;
  if (!sock) return false;
  if (sock.destroyed || sock.readyState === 'writeOnly' || sock.readyState === 'closed') return true;
  return false;
}

function cloneRow(row) {
  if (row === undefined || row === null) return row;
  if (typeof row === 'object' && !Array.isArray(row)) return { ...row };
  return row;
}

function estimateRowBytes(row) {
  if (!row || typeof row !== 'object') return 0;
  let total = 0;
  for (const k in row) {
    const v = row[k];
    if (typeof v === 'string') total += v.length;
    else if (Buffer.isBuffer(v)) total += v.byteLength;
  }
  return total;
}

function classifyReadSql(src) {
  if (typeof src !== 'string' || src.length > 600) return null;
  const direct = EXACT_READ_TARGETS.get(src);
  if (direct) return direct;
  const norm = normalizeSql(src);
  const exact = EXACT_READ_TARGETS.get(norm);
  if (exact) return exact;
  if (PIPELINE_JOBS_SELECT_RE.test(norm)) {
    return { table: 'pipeline_jobs', bucket: norm };
  }
  return null;
}

// Pre-analyze a write statement so invalidation can safely target a single idCol when unambiguous,
// and fail closed (clear whole table cache) for any bulk/multi-row/subquery/OR write.
function classifyWriteSql(src) {
  if (typeof src !== 'string') return null;
  if (/^\s*PRAGMA\b/i.test(src)) return null;
  const matched = [];
  let norm = null;
  for (const spec of TABLE_SPECS) {
    if (!src.includes(spec.name) && !spec.pattern.test(src)) continue;
    if (norm === null) norm = normalizeSql(src).replace(/;+\s*$/, '');
    const idCol = spec.idCol;
    const whereIdx = norm.search(/\bWHERE\b/i);
    const wherePart = whereIdx >= 0 ? norm.slice(whereIdx) : '';
    const hasOr = /\bOR\b/i.test(wherePart);
    const singleNamedWhere =
      !hasOr &&
      new RegExp(`\\bWHERE\\s+${idCol}\\s*=\\s*[@:$]${idCol}(?:\\s+AND\\b|$)`, 'i').test(wherePart);
    const singlePosWhere = new RegExp(`\\bWHERE\\s+${idCol}\\s*=\\s*\\?\\s*$`, 'i').test(wherePart);
    const isSingleInsert =
      /^INSERT\b/i.test(norm) &&
      !/\bSELECT\b/i.test(norm) &&
      new RegExp(`[@:$]${idCol}\\b`, 'i').test(norm);
    const mode = singleNamedWhere || isSingleInsert ? 'named' : singlePosWhere ? 'lastPos' : 'all';
    matched.push({ table: spec.name, idCol, mode });
  }
  return matched.length > 0 ? matched : null;
}

function extractSingleKey(entry, args) {
  if (entry.mode === 'named') {
    if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
      const v = args[0][entry.idCol];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return null;
  }
  if (entry.mode === 'lastPos') {
    if (args.length >= 1) {
      const last = args[args.length - 1];
      if (typeof last === 'string' && last.length > 0) return last;
    }
    return null;
  }
  return null;
}

function install({
  app = globalThis.__vfCustomApp,
  Database = null,
  httpTtlMs = DEFAULT_HTTP_TTL_MS,
  httpMaxEntries = DEFAULT_HTTP_MAX,
  sqlTtlMs = DEFAULT_SQL_TTL_MS,
  sqlMaxPerTable = DEFAULT_SQL_MAX,
  sqlJitter = true,
  sqlMaxChars = DEFAULT_SQL_MAX_CHARS,
  sqlSweepMs = DEFAULT_SQL_SWEEP_MS,
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfQueueTurbo?.active) {
    return globalThis.__vfQueueTurbo;
  }

  let active = true;
  const stats = {
    version: 'vf-queue-turbo-v3.3',
    installedAt: new Date().toISOString(),
    httpTtlMs,
    sqlTtlMs,
    sqlMaxPerTable,
    sqlJitter: !!sqlJitter,
    sqlMaxChars,
    sqlSweepMs,
    deadGetDropped: 0,
    httpCacheHits: 0,
    httpCacheMisses: 0,
    httpCacheStores: 0,
    httpCacheInvalidations: 0,
    sqlCacheHits: 0,
    sqlCacheMisses: 0,
    sqlCacheInvalidations: 0,
    sqlCacheKeyInvalidations: 0,
    sqlCacheSkippedLarge: 0,
    sqlCacheSwept: 0,
    sqlCacheEvicted: 0,
    sqlCacheChars: {},
    sqlByTableHits: {},
    middlewareInstalled: false,
    sqlHookInstalled: false,
  };

  // --- Layer 1 & 2: Express middleware (dead CLOSE-WAIT dropper + per-credential /api(/v1)/queue cache) ---
  const httpCache = new Map();
  let installedLayer = null;
  let routerStack = null;

  function clearHttpCache() {
    if (httpCache.size > 0) httpCache.clear();
    stats.httpCacheInvalidations++;
  }

  function vfQueueTurboMiddleware(req, res, next) {
    if (!active) return next();

    // Layer 1: drop already-closed/CLOSE-WAIT GET sockets before burning CPU on SB()/SQLite
    if (isDeadGetRequest(req, res)) {
      stats.deadGetDropped++;
      try { if (!res.writableEnded) res.end(); } catch {}
      return;
    }

    const url = req.originalUrl || req.url || '';

    // Invalidate queue cache on any mutating request to /api/(v1/)queue or /api/(v1/)jobs
    if (req.method !== 'GET' && req.method !== 'HEAD' && isQueueMutationPath(url)) {
      clearHttpCache();
      return next();
    }

    // Layer 2: per-credential short cache for GET /api/queue and GET /api/v1/queue (200 OK JSON only)
    if (httpTtlMs > 0 && req.method === 'GET' && isQueueGetPath(url)) {
      const credHash = hashCredentials(req);
      if (credHash) {
        const key = credHash + '\0' + url;
        const t = now();
        const entry = httpCache.get(key);
        if (entry && t < entry.expiresAt) {
          stats.httpCacheHits++;
          res.statusCode = 200;
          res.setHeader('Content-Type', entry.contentType);
          res.setHeader('Content-Length', String(entry.body.byteLength));
          res.setHeader('X-VF-Queue-Cache', 'hit');
          res.end(entry.body);
          return;
        }
        if (entry) httpCache.delete(key);
        stats.httpCacheMisses++;

        const origJson = typeof res.json === 'function' ? res.json : null;
        const origSend = typeof res.send === 'function' ? res.send : null;
        let captured = false;

        const storeBody = (body, contentType) => {
          if (captured || !active) return;
          captured = true;
          if (res.statusCode !== 200) return;
          const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
          if (buf.byteLength > 16 * 1024 * 1024) return;
          if (httpCache.size >= httpMaxEntries) {
            const oldest = httpCache.keys().next().value;
            if (oldest !== undefined) httpCache.delete(oldest);
          }
          httpCache.set(key, {
            body: buf,
            contentType: contentType || 'application/json; charset=utf-8',
            expiresAt: now() + httpTtlMs,
          });
          stats.httpCacheStores++;
        };

        if (origJson) {
          res.json = function vfQueueTurboJson(obj) {
            storeBody(obj, 'application/json; charset=utf-8');
            return origJson.call(this, obj);
          };
        }
        if (origSend) {
          res.send = function vfQueueTurboSend(body) {
            const ct = String(res.getHeader('content-type') || '');
            if (!captured && ct.toLowerCase().includes('application/json')) {
              storeBody(body, ct);
            }
            return origSend.call(this, body);
          };
        }
      }
    }

    return next();
  }

  if (app && (app._router?.stack || app.router?.stack)) {
    const stack = app._router?.stack || app.router?.stack;
    // Register a genuine Express Layer via app.use(), then place it right before the earliest
    // /api/queue or /api/v1/queue router (AFTER Express's built-in query & expressInit layers!).
    const prevLen = stack.length;
    app.use(vfQueueTurboMiddleware);
    if (stack.length > prevLen) {
      installedLayer = stack.pop();
      let insertAt = stack.findIndex(
        l =>
          l &&
          l.regexp &&
          (l.regexp.test('/api/queue') || l.regexp.test('/api/v1/queue')) &&
          !l.regexp.test('/__vf_probe_nonmatch__')
      );
      if (insertAt < 2) insertAt = Math.min(2, stack.length);
      stack.splice(insertAt, 0, installedLayer);
      routerStack = stack;
      stats.middlewareInstalled = true;
      stats.middlewareIndex = insertAt;
    }
  }

  // --- Layer 3: SQLite read cache for workflows, job_render_permits, playback_artifacts, pipeline_jobs ---
  let StatementProto = null;
  let origRun = null;
  let origGet = null;
  let wrappedRun = null;
  let wrappedGet = null;
  const sqlCachesByDb = new WeakMap();
  const perDbRefs = new Set(); // WeakRef to every per-database Map, so the sweep can reach them
  let sweepTimer = null;
  const readMatchCache = new Map();
  const writeMatchCache = new Map();

  function getReadTarget(src) {
    if (typeof src !== 'string') return null;
    if (readMatchCache.has(src)) return readMatchCache.get(src);
    const target = classifyReadSql(src);
    if (readMatchCache.size < MAX_SQL_MATCH_CACHE) readMatchCache.set(src, target);
    return target;
  }

  function getWriteTargets(src) {
    if (typeof src !== 'string') return null;
    if (writeMatchCache.has(src)) return writeMatchCache.get(src);
    const targets = classifyWriteSql(src);
    if (writeMatchCache.size < MAX_SQL_MATCH_CACHE) writeMatchCache.set(src, targets);
    return targets;
  }

  function getTableState(db, tableName) {
    let perDb = sqlCachesByDb.get(db);
    if (!perDb) {
      perDb = new Map();
      sqlCachesByDb.set(db, perDb);
      perDbRefs.add(new WeakRef(perDb));
    }
    let st = perDb.get(tableName);
    if (!st) {
      // entries: cacheKey ("bucket\0id") -> { value, expiresAt, id, chars, touchedAt }, least recently used first
      // byId: id -> Set<cacheKey> (for O(1) exact per-job_id invalidation!)
      st = { name: tableName, entries: new Map(), byId: new Map(), chars: 0 };
      perDb.set(tableName, st);
    }
    return st;
  }

  function deleteCacheKey(st, cacheKey) {
    const existing = st.entries.get(cacheKey);
    if (!existing) return;
    st.entries.delete(cacheKey);
    st.chars -= existing.chars;
    const set = st.byId.get(existing.id);
    if (set) {
      set.delete(cacheKey);
      if (set.size === 0) st.byId.delete(existing.id);
    }
  }

  function sweepSqlCache() {
    const t = now();
    const chars = {};
    for (const ref of perDbRefs) {
      const perDb = ref.deref();
      if (!perDb) { perDbRefs.delete(ref); continue; }
      for (const st of perDb.values()) {
        for (const [cacheKey, entry] of st.entries) {
          if (t >= entry.expiresAt) { deleteCacheKey(st, cacheKey); stats.sqlCacheSwept++; }
        }
        chars[st.name] = (chars[st.name] || 0) + st.chars;
      }
    }
    stats.sqlCacheChars = chars;
  }

  function invalidateSqlForWrite(db, src, args) {
    if (!db || typeof src !== 'string') return;
    const perDb = sqlCachesByDb.get(db);
    if (!perDb) return;
    const targets = getWriteTargets(src);
    if (!targets) return;
    for (const entry of targets) {
      const st = perDb.get(entry.table);
      if (!st || st.entries.size === 0) continue;
      const singleKey = extractSingleKey(entry, args);
      if (singleKey !== null) {
        const keys = st.byId.get(singleKey);
        if (keys && keys.size > 0) {
          for (const k of [...keys]) deleteCacheKey(st, k);
          st.byId.delete(singleKey);
          stats.sqlCacheKeyInvalidations++;
        }
      } else {
        st.entries.clear();
        st.byId.clear();
        st.chars = 0;
        stats.sqlCacheInvalidations++;
      }
    }
  }

  if (typeof Database === 'function' && sqlTtlMs > 0) {
    const tmpDb = new Database(':memory:');
    try {
      StatementProto = Object.getPrototypeOf(tmpDb.prepare('SELECT 1'));
    } finally {
      tmpDb.close();
    }
    origRun = StatementProto.run;
    origGet = StatementProto.get;

    wrappedRun = function vfQueueTurboSqlRun(...args) {
      if (!active) return origRun.apply(this, args);
      const db = this.database;
      const src = this.source;
      try {
        return origRun.apply(this, args);
      } finally {
        invalidateSqlForWrite(db, src, args);
      }
    };

    wrappedGet = function vfQueueTurboSqlGet(...args) {
      if (!active) return origGet.apply(this, args);
      const db = this.database;
      const src = this.source;
      if (!this.readonly) {
        try {
          return origGet.apply(this, args);
        } finally {
          invalidateSqlForWrite(db, src, args);
        }
      }
      if (db && args.length === 1 && typeof args[0] === 'string') {
        const target = getReadTarget(src);
        if (target) {
          const st = getTableState(db, target.table);
          const id = args[0];
          const cacheKey = target.bucket + '\0' + id;
          const t = now();
          const hit = st.entries.get(cacheKey);
          if (hit && t < hit.expiresAt) {
            if (t - hit.touchedAt > TOUCH_AFTER_MS) {
              hit.touchedAt = t;
              st.entries.delete(cacheKey);
              st.entries.set(cacheKey, hit);
            }
            stats.sqlCacheHits++;
            stats.sqlByTableHits[target.table] = (stats.sqlByTableHits[target.table] || 0) + 1;
            return cloneRow(hit.value);
          }
          if (hit) deleteCacheKey(st, cacheKey);
          stats.sqlCacheMisses++;
          const row = origGet.apply(this, args);
          if (row === undefined || (row !== null && typeof row === 'object' && !Array.isArray(row))) {
            const chars = estimateRowBytes(row);
            if (chars > MAX_CACHED_ROW_BYTES) {
              stats.sqlCacheSkippedLarge++;
              return row;
            }
            while (st.entries.size > 0 && (st.entries.size >= sqlMaxPerTable || st.chars + chars > sqlMaxChars)) {
              deleteCacheKey(st, st.entries.keys().next().value);
              stats.sqlCacheEvicted++;
            }
            st.entries.set(cacheKey, {
              value: cloneRow(row),
              expiresAt: t + jitteredSqlTtl(sqlTtlMs, cacheKey, sqlJitter),
              id,
              chars,
              touchedAt: t,
            });
            st.chars += chars;
            let set = st.byId.get(id);
            if (!set) {
              set = new Set();
              st.byId.set(id, set);
            }
            set.add(cacheKey);
          }
          return row;
        }
      }
      return origGet.apply(this, args);
    };

    StatementProto.run = wrappedRun;
    StatementProto.get = wrappedGet;
    stats.sqlHookInstalled = true;
    if (sqlSweepMs > 0) {
      sweepTimer = setInterval(() => { try { sweepSqlCache(); } catch {} }, sqlSweepMs);
      if (sweepTimer.unref) sweepTimer.unref();
    }
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    httpCache.clear();
    if (routerStack && installedLayer) {
      const idx = routerStack.indexOf(installedLayer);
      if (idx >= 0) routerStack.splice(idx, 1);
      installedLayer = null;
      routerStack = null;
    }
    if (StatementProto) {
      if (StatementProto.run === wrappedRun) StatementProto.run = origRun;
      if (StatementProto.get === wrappedGet) StatementProto.get = origGet;
    }
    if (publishGlobal && globalThis.__vfQueueTurbo === api) {
      delete globalThis.__vfQueueTurbo;
    }
    return true;
  }

  const api = { active: true, stats, clearHttpCache, sweepSqlCache, uninstall };
  if (publishGlobal) globalThis.__vfQueueTurbo = api;
  return api;
}

module.exports = {
  install,
  isDeadGetRequest,
  isQueueGetPath,
  isQueueMutationPath,
  hashCredentials,
  classifyReadSql,
  classifyWriteSql,
  DEFAULT_HTTP_TTL_MS,
  DEFAULT_SQL_TTL_MS,
};
