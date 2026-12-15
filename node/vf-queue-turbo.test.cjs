'use strict';
const assert = require('node:assert/strict');
const { install, isDeadGetRequest, isQueueGetPath, isQueueMutationPath } = require('./vf-queue-turbo.cjs');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

// Realistic Express app mock: query(0) + expressInit(1) attaching res.json/res.send + /api/queue(2)
function createMockApp() {
  const stack = [
    { handle: (_req, _res, next) => next(), name: 'query', regexp: /^\/?(?=\/|$)/i },
    {
      handle: (_req, res, next) => {
        res.status = function (c) { this.statusCode = c; return this; };
        res.json = function (obj) {
          this.setHeader('content-type', 'application/json; charset=utf-8');
          this.body = JSON.stringify(obj);
          this.writableEnded = true;
          return this;
        };
        res.send = function (b) {
          this.body = Buffer.isBuffer(b) ? b.toString('utf8') : String(b);
          this.writableEnded = true;
          return this;
        };
        next();
      },
      name: 'expressInit',
      regexp: /^\/?(?=\/|$)/i,
    },
  ];
  const app = {
    _router: { stack },
    use(fn, regexp = /^\/?(?=\/|$)/i) { stack.push({ handle: fn, name: fn.name || 'anon', regexp }); },
    dispatch(req, res) {
      let idx = 0;
      const next = () => {
        const layer = stack[idx++];
        if (!layer) return;
        layer.handle(req, res, next);
      };
      next();
    },
  };
  return app;
}

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    destroyed: false,
    writableEnded: false,
    body: null,
    headers,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    end(b) {
      if (b !== undefined) this.body = Buffer.isBuffer(b) ? b.toString('utf8') : String(b);
      this.writableEnded = true;
    },
  };
}

test('drops-dead-close-wait-get-requests', () => {
  const app = createMockApp();
  let routeCalls = 0;
  app.use((req, res) => { routeCalls++; res.json({ ok: true }); });
  const h = install({ app, publishGlobal: false });

  const deadReq = { method: 'GET', originalUrl: '/api/queue', headers: { cookie: 's=1' }, socket: { readyState: 'writeOnly' } };
  const deadRes = createMockRes();
  app.dispatch(deadReq, deadRes);
  assert.equal(routeCalls, 0);
  assert.equal(deadRes.writableEnded, true);
  assert.equal(h.stats.deadGetDropped, 1);

  const liveReq = { method: 'GET', originalUrl: '/api/queue', headers: { cookie: 's=1' }, socket: { readyState: 'open' } };
  const liveRes = createMockRes();
  app.dispatch(liveReq, liveRes);
  assert.equal(routeCalls, 1);
  assert.equal(liveRes.body, '{"ok":true}');

  assert.equal(isDeadGetRequest({ method: 'POST', socket: { readyState: 'writeOnly' } }, {}), false);
  h.uninstall();
});

test('per-credential-cache-isolation-v1-and-invalidation', () => {
  let clock = 10000;
  let routeCalls = 0;
  const app = createMockApp();
  app.use((req, res) => {
    if (req.method === 'POST') return res.json({ mutated: true });
    if (req.headers.authorization === 'Bearer bad') return res.status(401).json({ error: 'unauth' });
    routeCalls++;
    return res.json({ call: routeCalls, user: req.headers.cookie || req.headers.authorization || 'anon', url: req.originalUrl });
  });

  const h = install({ app, httpTtlMs: 12000, now: () => clock, publishGlobal: false });
  assert.equal(h.stats.middlewareIndex, 2);

  // User A first request -> miss & store
  const r1 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r1);
  assert.equal(routeCalls, 1);
  assert.equal(JSON.parse(r1.body).user, 'sid=userA');

  // User A second request within 12s -> cache hit!
  clock += 5000;
  const r2 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r2);
  assert.equal(routeCalls, 1);
  assert.equal(r2.headers['x-vf-queue-cache'], 'hit');

  // /api/v1/queue also caches per Bearer token
  const v1a = createMockRes(), v1b = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/v1/queue?limit=12', headers: { authorization: 'Bearer tok1' }, socket: { readyState: 'open' } }, v1a);
  app.dispatch({ method: 'GET', originalUrl: '/api/v1/queue?limit=12', headers: { authorization: 'Bearer tok1' }, socket: { readyState: 'open' } }, v1b);
  assert.equal(routeCalls, 2);
  assert.equal(v1b.headers['x-vf-queue-cache'], 'hit');

  // User B MUST NOT see User A's cached response!
  const rB = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userB' }, socket: { readyState: 'open' } }, rB);
  assert.equal(routeCalls, 3);
  assert.equal(JSON.parse(rB.body).user, 'sid=userB');

  // Unauthenticated request NEVER cached
  const rAnon1 = createMockRes(), rAnon2 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: {}, socket: { readyState: 'open' } }, rAnon1);
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: {}, socket: { readyState: 'open' } }, rAnon2);
  assert.equal(routeCalls, 5);

  // 401 response NEVER cached
  const r401a = createMockRes(), r401b = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { authorization: 'Bearer bad' }, socket: { readyState: 'open' } }, r401a);
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { authorization: 'Bearer bad' }, socket: { readyState: 'open' } }, r401b);
  assert.equal(r401b.statusCode, 401);
  assert.equal(r401b.headers['x-vf-queue-cache'], undefined);

  // POST /api/v1/queue/pause immediately invalidates cache!
  const rPost = createMockRes();
  app.dispatch({ method: 'POST', originalUrl: '/api/v1/queue/pause', headers: { authorization: 'Bearer tok1' }, socket: { readyState: 'open' } }, rPost);
  const r3 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r3);
  assert.equal(routeCalls, 6);

  // TTL expiry works
  clock += 13000;
  const r4 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r4);
  assert.equal(routeCalls, 7);

  assert.equal(h.uninstall(), true);
  assert.equal(app._router.stack.length, 3);
  assert.equal(h.uninstall(), false);
});

test('sqlite-4-table-cache-per-job-invalidation-and-bulk-clear', () => {
  let dbGets = 0;
  const wfRows = new Map([['wf-1', { id: 'wf-1', name: 'Doc' }]]);
  const pjRows = new Map([
    ['job-run', { job_id: 'job-run', stage: 'chunkRender', progress: 0.5, cost_actual_json: '{"a":1}' }],
    ['job-q1', { job_id: 'job-q1', stage: 'pending', progress: 0, cost_actual_json: null }],
    ['job-q2', { job_id: 'job-q2', stage: 'pending', progress: 0, cost_actual_json: null }],
  ]);

  class FakeStmt {
    constructor(db, sql) {
      this.database = db;
      this.source = sql;
      this.readonly = /^\s*SELECT\b/i.test(sql);
    }
    get(id) {
      dbGets++;
      if (this.source.includes('workflows')) return wfRows.get(id);
      if (this.source.includes('pipeline_jobs')) {
        const r = pjRows.get(id);
        if (!r) return undefined;
        return this.source.includes('SELECT *') ? { ...r, extra: 'full' } : { stage: r.stage, progress: r.progress };
      }
      return undefined;
    }
    run(...args) {
      if (this.source.includes('workflows')) {
        wfRows.set(args[1] || args[0], { id: args[1] || args[0], name: 'Updated' });
      } else if (this.source.includes('pipeline_jobs')) {
        if (args.length === 1 && typeof args[0] === 'object' && args[0].job_id) {
          const r = pjRows.get(args[0].job_id);
          if (r) r.progress = args[0].progress;
        } else if (this.source.includes('WHERE job_id = ?')) {
          const id = args[args.length - 1];
          const r = pjRows.get(id);
          if (r) r.stage = args[0];
        } else {
          // bulk update
          for (const r of pjRows.values()) r.stage = 'paused';
        }
      }
      return { changes: 1 };
    }
  }
  class FakeDb {
    prepare(sql) { return new FakeStmt(this, sql); }
    close() {}
  }

  let clock = 50000;
  const h = install({ app: null, Database: FakeDb, sqlTtlMs: 60000, now: () => clock, publishGlobal: false });
  const db = new FakeDb();
  const sWf = db.prepare('SELECT * FROM workflows WHERE id = ?');
  const sPerm = db.prepare('SELECT * FROM job_render_permits WHERE job_id = ?');
  const sPjAll = db.prepare('SELECT * FROM pipeline_jobs WHERE job_id = ?');
  const sPjSum = db.prepare(`SELECT stage, stage_detail, progress, steps_json, cost_estimate_json,
               provider_stats_json, project_slug, thumbnail_path, thumbnails_json,
               description_text, delete_final_after, folder_id
        FROM pipeline_jobs WHERE job_id = ?`);
  const sPjUpdNamed = db.prepare('UPDATE pipeline_jobs SET progress = @progress WHERE job_id = @job_id');
  const sPjUpdNamedAnd = db.prepare('UPDATE pipeline_jobs SET progress = @progress WHERE job_id = @job_id AND stage != \'completed\'');
  const sPjUpdNamedOr = db.prepare('UPDATE pipeline_jobs SET progress = @progress WHERE job_id = @job_id OR stage = \'pending\'');
  const sPjUpdPos = db.prepare('UPDATE pipeline_jobs SET stage = ? WHERE job_id = ?');
  const sPjBulk = db.prepare("UPDATE pipeline_jobs SET stage = 'paused' WHERE job_id IN (SELECT id FROM queue_jobs)");
  const sWfUpd = db.prepare('UPDATE workflows SET name = ? WHERE id = ?');

  // Workflows hit + shallow clone protection
  const a = sWf.get('wf-1');
  assert.equal(a.name, 'Doc');
  a.name = 'MUTATED';
  assert.equal(sWf.get('wf-1').name, 'Doc');
  assert.equal(dbGets, 1);

  // Undefined cached (queued jobs without permits)
  assert.equal(sPerm.get('job-q1'), undefined);
  assert.equal(sPerm.get('job-q1'), undefined);
  assert.equal(dbGets, 2);

  // pipeline_jobs summary & SELECT * cached in separate buckets!
  assert.equal(sPjSum.get('job-run').progress, 0.5);
  assert.equal(sPjAll.get('job-run').extra, 'full');
  assert.equal(sPjSum.get('job-q1').stage, 'pending');
  assert.equal(sPjSum.get('job-q2').stage, 'pending');
  assert.equal(dbGets, 6);
  // All 4 hit cache now
  assert.equal(sPjSum.get('job-run').progress, 0.5);
  assert.equal(sPjAll.get('job-run').extra, 'full');
  assert.equal(sPjSum.get('job-q1').stage, 'pending');
  assert.equal(sPjSum.get('job-q2').stage, 'pending');
  assert.equal(dbGets, 6);

  // Per-job_id named UPDATE invalidates ONLY job-run (both buckets!), NOT job-q1 or job-q2!
  sPjUpdNamed.run({ job_id: 'job-run', progress: 0.75 });
  assert.equal(h.stats.sqlCacheKeyInvalidations, 1);
  assert.equal(sPjSum.get('job-q1').stage, 'pending'); // STILL cached!
  assert.equal(sPjSum.get('job-q2').stage, 'pending'); // STILL cached!
  assert.equal(dbGets, 6);
  assert.equal(sPjSum.get('job-run').progress, 0.75); // fresh read!
  assert.equal(sPjAll.get('job-run').progress, 0.75); // fresh read!
  assert.equal(dbGets, 8);

  // Per-job_id named UPDATE with trailing AND invalidates ONLY job-run, NOT job-q1/job-q2!
  sPjUpdNamedAnd.run({ job_id: 'job-run', progress: 0.85 });
  assert.equal(h.stats.sqlCacheKeyInvalidations, 2);
  assert.equal(h.stats.sqlCacheInvalidations, 0);
  assert.equal(sPjSum.get('job-q1').stage, 'pending'); // STILL cached!
  assert.equal(sPjSum.get('job-q2').stage, 'pending'); // STILL cached!
  assert.equal(dbGets, 8);
  assert.equal(sPjSum.get('job-run').progress, 0.85); // fresh read!
  assert.equal(dbGets, 9);

  // Per-job_id positional UPDATE invalidates ONLY job-q1, NOT job-q2!
  sPjUpdPos.run('running', 'job-q1');
  assert.equal(h.stats.sqlCacheKeyInvalidations, 3);
  assert.equal(sPjSum.get('job-q2').stage, 'pending'); // STILL cached!
  assert.equal(dbGets, 9);
  assert.equal(sPjSum.get('job-q1').stage, 'running'); // fresh read!
  assert.equal(dbGets, 10);

  // WHERE with OR MUST fail-closed and clear whole table cache!
  sPjUpdNamedOr.run({ job_id: 'job-run', progress: 0.9 });
  assert.equal(h.stats.sqlCacheInvalidations, 1);
  assert.equal(sPjSum.get('job-q2').stage, 'pending'); // re-read after full clear!
  assert.equal(dbGets, 11);

  // Bulk UPDATE clears ENTIRE pipeline_jobs cache conservatively!
  sPjBulk.run();
  assert.equal(h.stats.sqlCacheInvalidations, 2);
  assert.equal(sPjSum.get('job-q2').stage, 'paused'); // fresh read!
  assert.equal(dbGets, 12);

  // Workflow update invalidates wf-1
  sWfUpd.run('Updated', 'wf-1');
  assert.equal(sWf.get('wf-1').name, 'Updated');
  assert.equal(dbGets, 13);

  assert.equal(h.uninstall(), true);
  sWf.get('wf-1');
  assert.equal(dbGets, 14);
});

test('path-matching', () => {
  assert.equal(isQueueGetPath('/api/queue'), true);
  assert.equal(isQueueGetPath('/api/queue?summary=1&recentLimit=12'), true);
  assert.equal(isQueueGetPath('/api/v1/queue?limit=12'), true);
  assert.equal(isQueueGetPath('/api/queue/counts'), false);
  assert.equal(isQueueMutationPath('/api/v1/queue/pause'), true);
  assert.equal(isQueueMutationPath('/api/v1/jobs/123'), true);
});

test('sqlite-default-10m-ttl-and-jittered-expiry-no-herd', () => {
  let dbGets = 0;
  class FakeStmt {
    constructor(db, sql) { this.database = db; this.source = sql; this.readonly = true; }
    get(id) { dbGets++; return { job_id: id, state: 'active' }; }
    run() { return { changes: 0 }; }
  }
  class FakeDb {
    prepare(sql) { return new FakeStmt(this, sql); }
    close() {}
  }
  let clock = 100000;
  const h = install({ app: null, Database: FakeDb, now: () => clock, publishGlobal: false });
  assert.equal(h.stats.sqlTtlMs, 600000);
  assert.equal(h.stats.sqlMaxPerTable, 2048);
  assert.equal(h.stats.sqlJitter, true);

  const db = new FakeDb();
  const s = db.prepare('SELECT * FROM job_render_permits WHERE job_id = ?');
  const ids = Array.from({ length: 40 }, (_, i) => `job-${i}-abcdef`);
  for (const id of ids) s.get(id);
  assert.equal(dbGets, 40);

  // At +470s (<0.8*600s=480s), ALL 40 must still hit!
  clock += 470000;
  for (const id of ids) s.get(id);
  assert.equal(dbGets, 40);

  // At +600s (exactly 1.0*600s), jitter spreads expiry across [480s..720s]: some expired, some still cached!
  clock += 130000;
  const beforeMid = dbGets;
  for (const id of ids) s.get(id);
  const midMisses = dbGets - beforeMid;
  assert.ok(midMisses > 5 && midMisses < 35, `expected jittered partial misses at 1.0x TTL, got ${midMisses}/40`);

  h.uninstall();
});

// v3.3: byte budget, sweep of expired rows, least recently used first out, and never a stale or wrong row.
function makeRowDb(rows) {
  let gets = 0;
  class Stmt {
    constructor(db, sql) { this.database = db; this.source = sql; this.readonly = /^\s*SELECT\b/i.test(sql); }
    get(id) { gets++; const r = rows.get(id); return r ? { ...r } : undefined; }
    run(...args) {
      if (this.source.includes('WHERE job_id = ?')) { const r = rows.get(args[args.length - 1]); if (r) r.steps_json = args[0]; }
      else for (const r of rows.values()) r.steps_json = 'bulk' + args[0];
      return { changes: 1 };
    }
  }
  class Db { prepare(sql) { return new Stmt(this, sql); } close() {} }
  return { Db, gets: () => gets };
}
const READ = 'SELECT * FROM pipeline_jobs WHERE job_id = ?';
const READ2 = 'SELECT stage, steps_json FROM pipeline_jobs WHERE job_id = ?';

test('sql-cache-keeps-to-its-character-budget-lru-first-out', () => {
  const rows = new Map(Array.from({ length: 50 }, (_, i) => ['j' + i, { job_id: 'j' + i, steps_json: 'x'.repeat(1000) }]));
  const d = makeRowDb(rows); let clock = 1e6;
  const h = install({ app: null, Database: d.Db, now: () => clock, sqlMaxChars: 10000, sqlSweepMs: 0, publishGlobal: false });
  const s = new d.Db().prepare(READ);
  for (let i = 0; i < 5; i++) s.get('j' + i);
  clock += 6000; s.get('j0');                       // j0 is used again, so it is no longer the oldest
  for (let i = 5; i < 14; i++) { clock += 1; s.get('j' + i); if (i % 3 === 0) { clock += 6000; s.get('j0'); } }
  h.sweepSqlCache();
  assert.ok(h.stats.sqlCacheChars.pipeline_jobs <= 10000, 'budget exceeded: ' + h.stats.sqlCacheChars.pipeline_jobs);
  assert.ok(h.stats.sqlCacheEvicted >= 5);
  let n = d.gets(); s.get('j0'); assert.equal(d.gets(), n, 'the used row must still be cached');
  n = d.gets(); s.get('j1'); assert.equal(d.gets(), n + 1, 'the unused row must be gone');
  h.uninstall();
});

test('sql-cache-sweep-drops-expired-rows-and-counts-back-to-zero', () => {
  const rows = new Map(Array.from({ length: 30 }, (_, i) => ['j' + i, { job_id: 'j' + i, steps_json: 'y'.repeat(500) }]));
  const d = makeRowDb(rows); let clock = 1e6;
  const h = install({ app: null, Database: d.Db, now: () => clock, sqlTtlMs: 60000, sqlSweepMs: 0, publishGlobal: false });
  const db = new d.Db(), s = db.prepare(READ), s2 = db.prepare(READ2);
  for (const id of rows.keys()) { s.get(id); s2.get(id); }
  h.sweepSqlCache(); assert.equal(h.stats.sqlCacheSwept, 0); assert.ok(h.stats.sqlCacheChars.pipeline_jobs > 30000);
  clock += 80000; h.sweepSqlCache();
  assert.equal(h.stats.sqlCacheSwept, 60); assert.equal(h.stats.sqlCacheChars.pipeline_jobs, 0);
  const n = d.gets(); s.get('j3'); assert.equal(d.gets(), n + 1);
  h.uninstall();
});

test('sql-cache-never-returns-a-stale-row-in-20000-random-steps', () => {
  const rows = new Map(Array.from({ length: 40 }, (_, i) => ['j' + i, { job_id: 'j' + i, steps_json: 'v0' }]));
  const d = makeRowDb(rows); let clock = 1e6, seed = 7; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const h = install({ app: null, Database: d.Db, now: () => clock, sqlTtlMs: 8000, sqlMaxChars: 7000, sqlSweepMs: 0, publishGlobal: false });
  const db = new d.Db(), reads = [db.prepare(READ), db.prepare(READ2)], one = db.prepare('UPDATE pipeline_jobs SET steps_json = ? WHERE job_id = ?'), bulk = db.prepare('UPDATE pipeline_jobs SET steps_json = ?');
  for (let i = 0; i < 20000; i++) {
    if (i % 300 === 299) h.sweepSqlCache();
    clock += rnd(400); const id = 'j' + rnd(42), k = rnd(100);
    if (k < 85) { const got = reads[rnd(2)].get(id), want = rows.get(id); assert.equal(got ? got.steps_json : undefined, want ? want.steps_json : undefined, 'stale row at step ' + i); if (got) got.steps_json = 'spoiled by the caller'; }
    else if (k < 97) one.run('v' + i + 'z'.repeat(rnd(900)), id);
    else if (k < 98) bulk.run(i);
    else h.sweepSqlCache();
  }
  h.sweepSqlCache(); assert.ok(h.stats.sqlCacheChars.pipeline_jobs >= 0 && h.stats.sqlCacheChars.pipeline_jobs <= 7000);
  assert.ok(h.stats.sqlCacheHits > 2000 && h.stats.sqlCacheEvicted > 100 && h.stats.sqlCacheSwept > 10, JSON.stringify([h.stats.sqlCacheHits, h.stats.sqlCacheEvicted, h.stats.sqlCacheSwept]));
  clock += 60000; h.sweepSqlCache(); assert.equal(h.stats.sqlCacheChars.pipeline_jobs, 0, 'the count must return to exactly 0');
  h.uninstall();
});

console.log(`ALL ${passed} TESTS PASSED`);
