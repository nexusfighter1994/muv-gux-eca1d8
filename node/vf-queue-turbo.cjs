'use strict';
// Live zero-restart /api/queue & SB() event-loop unblocker (H12).
// Problem: with 167+ queued jobs + 11 running jobs, each GET /api/queue calls SB() -> 192x bv() ->
// ~768 synchronous SQLite queries (workflows, job_render_permits, pipeline_jobs, playback_artifacts)
// + 800x JSON.parse() = 2.6s synchronous main-thread freeze + 1.7s Major GC = 4.3s stall!
// When :8000 Recv-Q fills with timed-out CLOSE-WAIT GET /api/queue clients, Express still executes
// SB() for every dead socket (positive-feedback death spiral pinning Recv-Q at 511/511).
// Fix (3 safe layers, 100% reversible via uninstall()):
//   1. Drop already-aborted/CLOSE-WAIT (socket.readyState === 'writeOnly' || destroyed) GET requests
//      immediately before executing heavy route handlers (zero data sent to dead socket).
//   2. Short 3s per-credential (SHA-256 of Cookie + Authorization) 200-OK response cache for
//      GET /api/queue (never caches unauthenticated or non-200 responses; immediately cleared on any
//      non-GET request to /api/queue or /api/jobs).
//   3. Short 2s SQLite read cache on Statement.prototype.get for the 3 hot single-key lookups
//      called 192x per SB(): workflows, job_render_permits, playback_artifacts (shallow-cloned,
//      immediately invalidated on any write statement mentioning that table).

const crypto = require('node:crypto');

const DEFAULT_HTTP_TTL_MS = 8000;
const DEFAULT_HTTP_MAX = 32;
const DEFAULT_SQL_TTL_MS = 5000;
const DEFAULT_SQL_MAX = 512;

const SQL_TARGETS = [
  {
    name: 'workflows',
    sql: 'SELECT * FROM workflows WHERE id = ?',
    tablePattern: /\bworkflows\b/i,
  },
  {
    name: 'job_render_permits',
    sql: 'SELECT * FROM job_render_permits WHERE job_id = ?',
    tablePattern: /\bjob_render_permits\b/i,
  },
  {
    name: 'playback_artifacts',
    sql: 'SELECT status FROM playback_artifacts WHERE job_id = ?',
    tablePattern: /\bplayback_artifacts\b/i,
  },
];

const SQL_BY_EXACT = new Map(SQL_TARGETS.map(t => [t.sql, t]));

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
  return pathOnly === '/api/queue' || pathOnly === '/api/queue/';
}

function isQueueMutationPath(url) {
  if (typeof url !== 'string') return false;
  const pathOnly = url.split('?')[0];
  return pathOnly.startsWith('/api/queue') || pathOnly.startsWith('/api/jobs');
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

function install({
  app = globalThis.__vfCustomApp,
  Database = null,
  httpTtlMs = DEFAULT_HTTP_TTL_MS,
  httpMaxEntries = DEFAULT_HTTP_MAX,
  sqlTtlMs = DEFAULT_SQL_TTL_MS,
  sqlMaxPerTable = DEFAULT_SQL_MAX,
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfQueueTurbo?.active) {
    return globalThis.__vfQueueTurbo;
  }

  let active = true;
  const stats = {
    version: 'vf-queue-turbo-v1',
    installedAt: new Date().toISOString(),
    httpTtlMs,
    sqlTtlMs,
    deadGetDropped: 0,
    httpCacheHits: 0,
    httpCacheMisses: 0,
    httpCacheStores: 0,
    httpCacheInvalidations: 0,
    sqlCacheHits: 0,
    sqlCacheMisses: 0,
    sqlCacheInvalidations: 0,
    middlewareInstalled: false,
    sqlHookInstalled: false,
  };

  // --- Layer 1 & 2: Express middleware (dead CLOSE-WAIT dropper + per-credential /api/queue cache) ---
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

    // Invalidate queue cache on any mutating request to /api/queue or /api/jobs
    if (req.method !== 'GET' && req.method !== 'HEAD' && isQueueMutationPath(url)) {
      clearHttpCache();
      return next();
    }

    // Layer 2: per-credential short cache for GET /api/queue (200 OK JSON only)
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
    // Register a genuine Express Layer via app.use(), then place it right before the /api/queue
    // router (AFTER Express's built-in query & expressInit layers that attach res.json/res.send!).
    const prevLen = stack.length;
    app.use(vfQueueTurboMiddleware);
    if (stack.length > prevLen) {
      installedLayer = stack.pop();
      let insertAt = stack.findIndex(l => l && l.regexp && l.regexp.test('/api/queue') && !l.regexp.test('/__vf_probe_nonmatch__'));
      if (insertAt < 0) insertAt = Math.min(2, stack.length);
      stack.splice(insertAt, 0, installedLayer);
      routerStack = stack;
      stats.middlewareInstalled = true;
      stats.middlewareIndex = insertAt;
    }
  }

  // --- Layer 3: SQLite read cache for workflows, job_render_permits, playback_artifacts ---
  let StatementProto = null;
  let origRun = null;
  let origGet = null;
  let wrappedRun = null;
  let wrappedGet = null;
  const sqlCachesByDb = new WeakMap();

  function getTableCache(db, tableName) {
    let perDb = sqlCachesByDb.get(db);
    if (!perDb) {
      perDb = new Map();
      sqlCachesByDb.set(db, perDb);
    }
    let m = perDb.get(tableName);
    if (!m) {
      m = new Map();
      perDb.set(tableName, m);
    }
    return m;
  }

  function invalidateSqlForWrite(db, src) {
    if (!db || typeof src !== 'string') return;
    const perDb = sqlCachesByDb.get(db);
    if (!perDb) return;
    for (const target of SQL_TARGETS) {
      if (src.includes(target.name) || target.tablePattern.test(src)) {
        const m = perDb.get(target.name);
        if (m && m.size > 0) {
          m.clear();
          stats.sqlCacheInvalidations++;
        }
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
        invalidateSqlForWrite(db, src);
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
          invalidateSqlForWrite(db, src);
        }
      }
      if (db && args.length === 1 && typeof args[0] === 'string') {
        let target = SQL_BY_EXACT.get(src);
        if (!target && typeof src === 'string' && src.length < 120) {
          target = SQL_BY_EXACT.get(normalizeSql(src));
        }
        if (target) {
          const cache = getTableCache(db, target.name);
          const key = args[0];
          const t = now();
          const hit = cache.get(key);
          if (hit && t < hit.expiresAt) {
            stats.sqlCacheHits++;
            return cloneRow(hit.value);
          }
          if (hit) cache.delete(key);
          stats.sqlCacheMisses++;
          const row = origGet.apply(this, args);
          if (row === undefined || (row !== null && typeof row === 'object' && !Array.isArray(row))) {
            if (cache.size >= sqlMaxPerTable) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(key, { value: cloneRow(row), expiresAt: t + sqlTtlMs });
          }
          return row;
        }
      }
      return origGet.apply(this, args);
    };

    StatementProto.run = wrappedRun;
    StatementProto.get = wrappedGet;
    stats.sqlHookInstalled = true;
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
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

  const api = { active: true, stats, clearHttpCache, uninstall };
  if (publishGlobal) globalThis.__vfQueueTurbo = api;
  return api;
}

module.exports = {
  install,
  isDeadGetRequest,
  isQueueGetPath,
  isQueueMutationPath,
  hashCredentials,
  DEFAULT_HTTP_TTL_MS,
  DEFAULT_SQL_TTL_MS,
};
