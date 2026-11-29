'use strict';
const assert = require('node:assert/strict');
const { install, isDeadGetRequest, isQueueGetPath } = require('./vf-queue-turbo.cjs');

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

  // Dead writeOnly (CLOSE-WAIT) socket
  const deadReq = { method: 'GET', originalUrl: '/api/queue', headers: { cookie: 's=1' }, socket: { readyState: 'writeOnly' } };
  const deadRes = createMockRes();
  app.dispatch(deadReq, deadRes);
  assert.equal(routeCalls, 0);
  assert.equal(deadRes.writableEnded, true);
  assert.equal(h.stats.deadGetDropped, 1);

  // Live open socket runs normally
  const liveReq = { method: 'GET', originalUrl: '/api/queue', headers: { cookie: 's=1' }, socket: { readyState: 'open' } };
  const liveRes = createMockRes();
  app.dispatch(liveReq, liveRes);
  assert.equal(routeCalls, 1);
  assert.equal(liveRes.body, '{"ok":true}');

  // POST on writeOnly is NOT dropped (only GET)
  assert.equal(isDeadGetRequest({ method: 'POST', socket: { readyState: 'writeOnly' } }, {}), false);
  h.uninstall();
});

test('per-credential-cache-isolation-and-invalidation', () => {
  let clock = 10000;
  let routeCalls = 0;
  const app = createMockApp();
  app.use((req, res) => {
    if (req.method === 'POST') return res.json({ mutated: true });
    if (req.headers.authorization === 'Bearer bad') return res.status(401).json({ error: 'unauth' });
    routeCalls++;
    return res.json({ call: routeCalls, user: req.headers.cookie || req.headers.authorization || 'anon' });
  });

  const h = install({ app, httpTtlMs: 3000, now: () => clock, publishGlobal: false });

  // User A first request -> miss & store
  const r1 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r1);
  assert.equal(routeCalls, 1);
  assert.equal(JSON.parse(r1.body).user, 'sid=userA');

  // User A second request within 3s -> cache hit!
  clock += 1000;
  const r2 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r2);
  assert.equal(routeCalls, 1);
  assert.equal(r2.headers['x-vf-queue-cache'], 'hit');
  assert.equal(JSON.parse(r2.body).user, 'sid=userA');

  // User B MUST NOT see User A's cached response!
  const rB = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userB' }, socket: { readyState: 'open' } }, rB);
  assert.equal(routeCalls, 2);
  assert.equal(JSON.parse(rB.body).user, 'sid=userB');

  // Unauthenticated request NEVER cached
  const rAnon1 = createMockRes(), rAnon2 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: {}, socket: { readyState: 'open' } }, rAnon1);
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: {}, socket: { readyState: 'open' } }, rAnon2);
  assert.equal(routeCalls, 4);

  // 401 response NEVER cached
  const r401a = createMockRes(), r401b = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { authorization: 'Bearer bad' }, socket: { readyState: 'open' } }, r401a);
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { authorization: 'Bearer bad' }, socket: { readyState: 'open' } }, r401b);
  assert.equal(r401b.statusCode, 401);
  assert.equal(r401b.headers['x-vf-queue-cache'], undefined);

  // POST /api/queue/pause immediately invalidates cache!
  const rPost = createMockRes();
  app.dispatch({ method: 'POST', originalUrl: '/api/queue/pause', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, rPost);
  const r3 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r3);
  assert.equal(routeCalls, 5);

  // TTL expiry works
  clock += 3500;
  const r4 = createMockRes();
  app.dispatch({ method: 'GET', originalUrl: '/api/queue?summary=1', headers: { cookie: 'sid=userA' }, socket: { readyState: 'open' } }, r4);
  assert.equal(routeCalls, 6);

  // Uninstall cleanly removes middleware (leaves query + expressInit + route = 3)
  assert.equal(h.uninstall(), true);
  assert.equal(app._router.stack.length, 3);
  assert.equal(h.uninstall(), false);
});

test('sqlite-3-table-cache-and-write-invalidation', () => {
  // Fake better-sqlite3 Database constructor
  let dbGets = 0;
  const rows = new Map([['wf-1', { id: 'wf-1', name: 'Doc' }]]);
  class FakeStmt {
    constructor(db, sql) {
      this.database = db;
      this.source = sql;
      this.readonly = /^\s*SELECT\b/i.test(sql);
    }
    get(id) {
      dbGets++;
      return rows.get(id);
    }
    run(id, name) {
      rows.set(id, { id, name });
      return { changes: 1 };
    }
  }
  class FakeDb {
    prepare(sql) { return new FakeStmt(this, sql); }
    close() {}
  }

  let clock = 50000;
  const h = install({ app: null, Database: FakeDb, sqlTtlMs: 2000, now: () => clock, publishGlobal: false });
  const db = new FakeDb();
  const sGet = db.prepare('SELECT * FROM workflows WHERE id = ?');
  const sMiss = db.prepare('SELECT * FROM job_render_permits WHERE job_id = ?');
  const sUpd = db.prepare('UPDATE workflows SET name = ? WHERE id = ?');

  // Hit + shallow clone protection
  const a = sGet.get('wf-1');
  assert.equal(a.name, 'Doc');
  assert.equal(dbGets, 1);
  a.name = 'MUTATED';
  const b = sGet.get('wf-1');
  assert.equal(b.name, 'Doc'); // clone protected!
  assert.equal(dbGets, 1);
  assert.equal(h.stats.sqlCacheHits, 1);

  // Caches undefined too (167 queued jobs without permits!)
  assert.equal(sMiss.get('job-q1'), undefined);
  assert.equal(sMiss.get('job-q1'), undefined);
  assert.equal(dbGets, 2);
  assert.equal(h.stats.sqlCacheHits, 2);

  // Write invalidates immediately
  sUpd.run('wf-1', 'Updated');
  const c = sGet.get('wf-1');
  assert.equal(c.name, 'Updated');
  assert.equal(dbGets, 3);

  // Uninstall restores prototype cleanly
  assert.equal(h.uninstall(), true);
  sGet.get('wf-1');
  assert.equal(dbGets, 4);
});

test('path-matching', () => {
  assert.equal(isQueueGetPath('/api/queue'), true);
  assert.equal(isQueueGetPath('/api/queue?summary=1&recentLimit=12'), true);
  assert.equal(isQueueGetPath('/api/queue/counts'), false);
});

console.log(`ALL ${passed} TESTS PASSED`);
