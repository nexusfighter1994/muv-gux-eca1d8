'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const req = createRequire('/app/server/dist/index.mjs');
const Database = req('better-sqlite3');
const turbo = require('../node/vf-sqlite-turbo.cjs');

function makeTempDb(filename = 'test.db') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-sqlite-turbo-'));
  const dbPath = path.join(dir, filename);
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE operation_checkpoints (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
  `);
  return {
    db,
    cleanup() {
      try { db.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

test('heartbeat throttle: 1st writes, 2nd within 10s skipped, different ID writes, after 10s writes again', () => {
  let t = 100000;
  const { db, cleanup } = makeTempDb('other.db');
  db.prepare("INSERT INTO operation_checkpoints (id, status, updated_at) VALUES (1, 'running', 't0'), (2, 'running', 't0')").run();
  const hbStmt = db.prepare("UPDATE operation_checkpoints SET updated_at = ? WHERE id = ? AND status = 'running'");
  const readStmt = db.prepare('SELECT updated_at FROM operation_checkpoints WHERE id = ?');

  const handle = turbo.install({ Database, heartbeatThrottleMs: 10000, settingsTtlMs: 1000, now: () => t });
  try {
    assert.equal(turbo.install({ Database }), handle);
    assert.equal(hbStmt.run('t1', 1).changes, 1);
    assert.equal(readStmt.get(1).updated_at, 't1');
    assert.equal(handle.stats.passedHeartbeats, 1);
    assert.equal(handle.stats.throttledHeartbeats, 0);

    t += 5000;
    const r2 = hbStmt.run('t2', 1);
    assert.deepEqual(r2, { changes: 0, lastInsertRowid: 0 });
    assert.equal(readStmt.get(1).updated_at, 't1');
    assert.equal(handle.stats.throttledHeartbeats, 1);

    assert.equal(hbStmt.run('t2-id2', 2).changes, 1);
    assert.equal(readStmt.get(2).updated_at, 't2-id2');
    assert.equal(handle.stats.passedHeartbeats, 2);

    t += 5000;
    assert.equal(hbStmt.run('t3', 1).changes, 1);
    assert.equal(readStmt.get(1).updated_at, 't3');
    assert.equal(handle.stats.passedHeartbeats, 3);
  } finally {
    handle.uninstall();
    cleanup();
  }
});

test('settings cache: hit within TTL, shallow copy isolation, instant invalidation on UPDATE/INSERT', () => {
  let t = 50000;
  const { db, cleanup } = makeTempDb('other.db');
  db.prepare('INSERT INTO app_settings (key, value_json) VALUES (?, ?)').run('general', '{"theme":"dark"}');

  const getStmt = db.prepare('SELECT value_json FROM app_settings WHERE key = ?');
  const upsertStmt = db.prepare('INSERT INTO app_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json');
  const updateStmt = db.prepare("UPDATE app_settings SET value_json = ? WHERE key = 'general'");

  const handle = turbo.install({ Database, settingsTtlMs: 1000, now: () => t });
  try {
    const a = getStmt.get('general');
    assert.deepEqual(a, { value_json: '{"theme":"dark"}' });
    assert.equal(handle.stats.settingsCacheMisses, 1);
    a.value_json = 'MUTATED';

    t += 500;
    const b = getStmt.get('general');
    assert.deepEqual(b, { value_json: '{"theme":"dark"}' });
    assert.notEqual(a, b);
    assert.equal(handle.stats.settingsCacheHits, 1);

    updateStmt.run('{"theme":"light"}');
    assert.deepEqual(getStmt.get('general'), { value_json: '{"theme":"light"}' });
    assert.equal(handle.stats.settingsCacheMisses, 2);

    assert.deepEqual(getStmt.get('general'), { value_json: '{"theme":"light"}' });
    assert.equal(handle.stats.settingsCacheHits, 2);

    upsertStmt.run('general', '{"theme":"contrast"}');
    assert.deepEqual(getStmt.get('general'), { value_json: '{"theme":"contrast"}' });
    assert.equal(handle.stats.settingsCacheMisses, 3);

    t += 1000;
    assert.deepEqual(getStmt.get('general'), { value_json: '{"theme":"contrast"}' });
    assert.equal(handle.stats.settingsCacheMisses, 4);
  } finally {
    handle.uninstall();
    cleanup();
  }
});

test('PRAGMAs synchronous=NORMAL (1), cache_size=-131072, temp_store=2, journal_size_limit=64MB, mmap_size=256MB applied once on vidforge.db (deferred inside tx)', () => {
  const { db, cleanup } = makeTempDb('vidforge.db');
  db.pragma('synchronous = FULL');
  db.pragma('cache_size = -2000');
  db.pragma('temp_store = 0');
  db.pragma('journal_size_limit = -1');
  db.pragma('mmap_size = 0');

  // Simulate an already-open transaction when hot-installing live.
  db.exec('BEGIN');
  const handle = turbo.install({ Database });
  try {
    db.prepare('INSERT INTO app_settings (key, value_json) VALUES (?, ?)').run('k1', '1');
    assert.equal(handle.stats.pragmaErrors, 0);
    assert.equal(handle.stats.pragmasApplied, false, 'deferred while inside active transaction');
    db.exec('COMMIT');

    const row = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get('k1');
    assert.deepEqual(row, { value_json: '1' });
    assert.equal(handle.stats.pragmasApplied, true);
    assert.equal(db.pragma('synchronous', { simple: true }), 1);
    assert.equal(db.pragma('cache_size', { simple: true }), -131072);
    assert.equal(db.pragma('temp_store', { simple: true }), 2);
    assert.equal(db.pragma('journal_size_limit', { simple: true }), 67108864);
    assert.equal(db.pragma('mmap_size', { simple: true }), 268435456);
  } finally {
    handle.uninstall();
    cleanup();
  }
});

test('uninstall restores original Statement.prototype.run and .get', () => {
  let t = 1000;
  const { db, cleanup } = makeTempDb('other.db');
  db.prepare("INSERT INTO operation_checkpoints (id, status, updated_at) VALUES (1, 'running', 't0')").run();
  db.prepare('INSERT INTO app_settings (key, value_json) VALUES (?, ?)').run('general', '"v1"');

  const hbStmt = db.prepare("UPDATE operation_checkpoints SET updated_at = ? WHERE id = ? AND status = 'running'");
  const getStmt = db.prepare('SELECT value_json FROM app_settings WHERE key = ?');
  const readHb = db.prepare('SELECT updated_at FROM operation_checkpoints WHERE id = 1');

  const handle = turbo.install({ Database, heartbeatThrottleMs: 10000, settingsTtlMs: 5000, now: () => t });
  hbStmt.run('t1', 1);
  assert.equal(hbStmt.run('t2', 1).changes, 0);
  getStmt.get('general');
  getStmt.get('general');
  assert.equal(handle.stats.settingsCacheHits, 1);

  assert.equal(handle.uninstall(), true);
  assert.equal(handle.active, false);
  assert.equal(globalThis.__vfSqliteTurbo, undefined);
  assert.equal(handle.uninstall(), false);

  assert.equal(hbStmt.run('t3', 1).changes, 1);
  assert.equal(readHb.get().updated_at, 't3');
  db.exec("UPDATE app_settings SET value_json = '\"v2\"' WHERE key = 'general'");
  assert.deepEqual(getStmt.get('general'), { value_json: '"v2"' });
  cleanup();
});

test('heartbeat throttle defaults to 30 s and can be changed live (2026-12-20)', () => {
  const turbo = require(path.join(__dirname, '..', 'node', 'vf-sqlite-turbo.cjs'));
  let t = 500000;
  const handle = turbo.install({ Database, now: () => t });
  try {
    assert.equal(handle.stats.heartbeatThrottleMs, 30000);
    const db = new Database(':memory:');
    db.exec("CREATE TABLE operation_checkpoints (id INTEGER PRIMARY KEY, status TEXT, updated_at TEXT)");
    db.prepare("INSERT INTO operation_checkpoints VALUES (1, 'running', 'a')").run();
    const hb = db.prepare(turbo.HEARTBEAT_SQL);
    assert.equal(hb.run('b', 1).changes, 1);
    t += 20000; assert.equal(hb.run('c', 1).changes, 0, 'throttled inside 30 s');
    t += 10000; assert.equal(hb.run('d', 1).changes, 1, 'passes after 30 s');
    assert.equal(handle.setHeartbeatThrottleMs(5000), 5000);
    t += 6000; assert.equal(hb.run('e', 1).changes, 1);
    assert.throws(() => handle.setHeartbeatThrottleMs(-1), RangeError);
    db.close();
  } finally { handle.uninstall(); }
});
