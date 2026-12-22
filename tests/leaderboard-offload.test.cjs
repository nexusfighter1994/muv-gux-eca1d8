'use strict';
// Tests for node/leaderboard-offload.cjs. Needs better-sqlite3: SQLITE=/app/node_modules/better-sqlite3 (container).
// Optional TSI_FILE=<String(tsi) of the live bundle> + ESI='<esi value>': the extraction must find all nine statements.
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process');
const M = require(process.env.MOD || path.join(__dirname, '..', 'node', 'leaderboard-offload.cjs'));
const CHILD = process.env.CHILD || path.join(__dirname, '..', 'node', 'leaderboard-offload-child.cjs');
const SQLITE = process.env.SQLITE || 'better-sqlite3';
const Database = require(SQLITE);

const esi = "(u.meta_json IS NULL OR json_extract(u.meta_json, '$.mock') IS NOT 1)";
// Stand-in for tsi with the same statements and read methods (texts copied from the 2026.12.08.13 bundle).
function tsiLike(L, o) {
  const Zkr = (e, ...t) => { try { return L.prepare(e).get(...t); } catch { return null; } };
  let a = L.prepare(`SELECT a.job_id, a.completed_at, a.duration_seconds, a.language, a.translated, a.animation_scenes, a.broll_clips
       FROM analytics_jobs a LEFT JOIN queue_jobs q ON q.id = a.job_id
      WHERE a.status = 'completed' AND (q.id IS NULL OR q.status = 'completed') AND a.completed_at IS NOT NULL
        AND a.completed_at >= ?`).all(o);
  let E = Object.fromEntries(L.prepare(`SELECT u.model AS model, SUM(u.quantity) AS minutes FROM usage_records u
      WHERE u.provider = 'heygen2api' AND u.unit = 'avatar_minutes' AND ${esi} AND u.ts >= ? GROUP BY u.model`).all(o).map(F => [F.model, Number(F.minutes) || 0])),
    S = `u.unit = 'images' AND ${esi} AND u.ts >= ?
    AND NOT (json_extract(u.meta_json, '$.predictionId') IS NOT NULL
      AND json_extract(u.meta_json, '$.operation') IS NULL
      AND json_extract(u.meta_json, '$.category') IS NOT 'thumbnails')`,
    T = L.prepare(`SELECT SUM(u.quantity) AS total,
            SUM(CASE WHEN (json_extract(u.meta_json, '$.category') = 'thumbnails' OR json_extract(u.meta_json, '$.operation') IN ('thumbnail-generate', 'thumbnail-edit')) THEN u.quantity ELSE 0 END) AS thumbnails,
            SUM(CASE WHEN json_extract(u.meta_json, '$.operation') IN ('reference-image-edit', 'thumbnail-edit') THEN u.quantity ELSE 0 END) AS edits
       FROM usage_records u WHERE ${S}`).get(o), C = new Map;
  for (let F of L.prepare(`SELECT u.ts, SUM(u.quantity) AS n FROM usage_records u WHERE ${S} GROUP BY u.ts`).iterate(o)) C.set(F.ts.slice(0, 10), (C.get(F.ts.slice(0, 10)) || 0) + F.n);
  let I = L.prepare(`SELECT SUM(cost) AS total,
            SUM(CASE WHEN provider IN ('runpod', 'vastai', 'ltx-custom') THEN cost ELSE 0 END) AS gpu,
            SUM(CASE WHEN unit = 'tokens' THEN cost ELSE 0 END) AS llm
       FROM usage_records WHERE cost IS NOT NULL AND cost > 0 AND ts >= ?`).get(o),
    N = L.prepare(`SELECT COUNT(*) AS n FROM (
       SELECT a.job_id, SUM(u.cost) AS cost, SUM(CASE WHEN u.cost IS NULL THEN 1 ELSE 0 END) AS unpriced
         FROM analytics_jobs a JOIN usage_records u ON u.job_id = a.job_id
        WHERE a.status = 'completed' AND a.duration_seconds >= 600 AND a.completed_at >= ?
        GROUP BY a.job_id)
      WHERE unpriced = 0 AND cost < 0.5`).get(o),
    R = Zkr("SELECT COUNT(*) AS n FROM (SELECT job_id, MIN(ts) AS first FROM usage_records WHERE job_id LIKE 'ebook:%' GROUP BY job_id) WHERE first >= ?", o)?.n || 0,
    Mm = Zkr("SELECT COUNT(*) AS n FROM ebooks WHERE status IN ('completed', 'complete', 'ready') AND created_at >= ?", o)?.n || 0,
    O = Zkr("SELECT COUNT(*) AS n FROM channels WHERE created_at >= ?", o)?.n || 0;
  return { videos: a.length, jobs: a, E, T, days: [...C], I, N, R, Mm, O };
}

function makeDb(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE analytics_jobs(job_id TEXT, status TEXT, completed_at TEXT, duration_seconds REAL, language TEXT, translated INT, animation_scenes INT, broll_clips INT);
    CREATE TABLE queue_jobs(id TEXT, status TEXT);
    CREATE TABLE usage_records(job_id TEXT, provider TEXT, unit TEXT, model TEXT, quantity REAL, cost REAL, ts TEXT, meta_json TEXT);
    CREATE TABLE ebooks(status TEXT, created_at TEXT); CREATE TABLE channels(created_at TEXT);`);
  const aj = db.prepare('INSERT INTO analytics_jobs VALUES (?,?,?,?,?,?,?,?)'), q = db.prepare('INSERT INTO queue_jobs VALUES (?,?)');
  const ur = db.prepare('INSERT INTO usage_records VALUES (?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 60; i++) {
    const day = `2026-12-${String(1 + (i % 20)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00Z`;
    aj.run('j' + i, i % 7 ? 'completed' : 'failed', day, 300 + i * 20, ['de', 'en', 'ja'][i % 3], i % 2, i, i * 2);
    if (i % 5) q.run('j' + i, i % 11 ? 'completed' : 'running');
    ur.run('j' + i, 'surplus', 'tokens', 'm', 1, 0.01 * i, day, null);
    ur.run('j' + i, 'openlux', 'images', 'x', 2, i % 4 ? 0.02 : null, day, JSON.stringify(i % 3 ? { category: 'thumbnails' } : { operation: 'reference-image-edit' }));
    ur.run('j' + i, 'heygen2api', 'avatar_minutes', 'avatar_' + (3 + (i % 3)), 1.5, 0, day, i % 9 ? null : '{"mock":1}');
    if (i % 10 === 0) ur.run('ebook:' + i, 'surplus', 'tokens', 'm', 1, 0.1, day, null);
  }
  db.prepare("INSERT INTO ebooks VALUES ('ready','2026-12-05')").run();
  db.prepare("INSERT INTO channels VALUES ('2026-12-07')").run();
  return db;
}

let pass = 0;
const t = async (name, fn) => { try { await fn(); pass += 1; console.log('ok   ' + name); } catch (e) { console.log('FAIL ' + name + ': ' + (e && e.stack || e)); process.exitCode = 1; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lbo-'));
  const file = path.join(dir, 'v.db');
  const db = makeDb(file);
  const since = '2026-12-03T00:00:00Z';
  const statements = M.extractStatements(String(tsiLike), esi);
  const stock = tsiLike(db, since);
  const runReal = async () => M.runChild({ spawn: cp.spawn, execPath: process.execPath, os },
    { dbPath: file, statements, param: since, sqlitePath: require.resolve(SQLITE), childPath: CHILD, timeoutMs: 60000, nice: 10 });

  await t('extract finds all nine statements of the stand-in', () => {
    assert.strictEqual(statements.length, 9);
    assert.deepStrictEqual(statements.map(s => s.key), M.KINDS.map(k => k.key));
    assert.ok(statements.every(s => !s.sql.includes('${')));
  });
  await t('extract throws on a missing statement', () => {
    assert.throws(() => M.extractStatements(String(tsiLike).replace('GROUP BY u.model', 'GROUP BY 1'), esi), /avatar/);
  });
  if (process.env.TSI_FILE) await t('extract on the live bundle source', () => {
    const st = M.extractStatements(fs.readFileSync(process.env.TSI_FILE, 'utf8'), process.env.ESI);
    assert.strictEqual(st.length, 9);
    const mine = new Map(statements.map(s => [s.key, s.sql.replace(/\s+/g, ' ')]));
    for (const s of st) assert.strictEqual(s.sql.replace(/\s+/g, ' '), mine.get(s.key), s.key);
  });
  const res = await runReal();
  await t('child computes the rows read-only', () => {
    assert.ok(res.at > 0 && res.rows.jobs.length === stock.videos);
    assert.strictEqual(Object.keys(res.rows).length, 9);
  });
  await t('served result equals the stock computation', () => {
    const state = M.createState({});
    const un = M.wrapPrepare(db, statements, state);
    state.result = res;
    const got = tsiLike(db, since);
    un();
    assert.deepStrictEqual(got, stock);
    assert.strictEqual(state.served, 9);
    assert.strictEqual(state.passed + state.missing + state.stale + state.mismatchParam, 0);
    assert.ok(state.lastRunAt > 0, 'lastRunAt set by the jobs statement');
  });
  await t('other SQL and another parameter go to the stock prepare', () => {
    const state = M.createState({});
    const un = M.wrapPrepare(db, statements, state);
    state.result = res;
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM channels').get().n, 1);
    const other = tsiLike(db, '2026-12-10T00:00:00Z');
    un();
    assert.deepStrictEqual(other, tsiLike(db, '2026-12-10T00:00:00Z'));
    assert.strictEqual(state.served, 0);
    assert.strictEqual(state.mismatchParam, 9);
  });
  await t('old result, no result and off all use the stock path', () => {
    const state = M.createState({ maxAgeMs: 1000 });
    const un = M.wrapPrepare(db, statements, state);
    assert.deepStrictEqual(tsiLike(db, since), stock); // no result
    state.result = { ...res, at: Date.now() - 5000 };
    assert.deepStrictEqual(tsiLike(db, since), stock); // stale
    state.result = res; state.maxAgeMs = 60000; state.enabled = false;
    assert.deepStrictEqual(tsiLike(db, since), stock); // off
    un();
    assert.strictEqual(state.served, 0);
    assert.strictEqual(state.missing, 9); assert.strictEqual(state.stale, 9); assert.strictEqual(state.passed, 27);
  });
  await t('fresh rows reflect the snapshot, not later writes', () => {
    const state = M.createState({});
    const un = M.wrapPrepare(db, statements, state);
    state.result = res;
    db.prepare("INSERT INTO channels VALUES ('2026-12-19')").run();
    const got = tsiLike(db, since);
    un();
    assert.strictEqual(got.O, 1);
    assert.strictEqual(tsiLike(db, since).O, 2);
    db.prepare("DELETE FROM channels WHERE created_at='2026-12-19'").run();
  });
  await t('strict mode throws instead of running an unserved leaderboard statement', () => {
    const state = M.createState({});
    const un = M.wrapPrepare(db, statements, state);
    state.strict = true;
    assert.throws(() => db.prepare(statements[0].sql), /strict/);
    assert.throws(() => db.prepare('SELECT 1 FROM usage_records'), /strict/);
    assert.strictEqual(db.prepare('SELECT 1 AS x').get().x, 1);
    state.result = res;
    assert.throws(() => db.prepare(statements[4].sql).get('other'), /strict/);
    un();
  });
  await t('uninstall restores the prototype prepare; double wrap refused', () => {
    const state = M.createState({});
    const un = M.wrapPrepare(db, statements, state);
    assert.throws(() => M.wrapPrepare(db, statements, state), /already/);
    assert.ok(un());
    assert.ok(!Object.prototype.hasOwnProperty.call(db, 'prepare'));
    assert.strictEqual(db.prepare, Database.prototype.prepare);
  });
  await t('due: lead before the daily recompute, once', () => {
    const s = M.createState({ leadMs: 1000 });
    const floor = 10000, now = 50000;
    s.lastRunAt = now - 8500; assert.strictEqual(M.due(s, now, floor), false);
    s.lastRunAt = now - 9500; assert.strictEqual(M.due(s, now, floor), true);
    s.result = { at: now - 100 }; assert.strictEqual(M.due(s, now, floor), false);
    s.result = { at: now - 2000 }; assert.strictEqual(M.due(s, now, floor), true);
    s.lastRunAt = null; s.result = null; assert.strictEqual(M.due(s, now, floor), true);
    s.result = { at: now - 10 }; assert.strictEqual(M.due(s, now, floor), false);
    s.running = 'x'; s.result = null; assert.strictEqual(M.due(s, now, floor), false);
    const b = M.createState({ startDelayMs: 60000 });
    assert.strictEqual(M.due(b, Date.now(), floor), false, 'boot waits while the last run is unknown');
    assert.strictEqual(M.due(b, Date.now() + 61000, floor), true);
    b.lastRunAt = Date.now() - 9500; assert.strictEqual(M.due(b, Date.now(), 10000), true, 'known last run: no start delay');
  });
  await t('scheduler runNow fills the result; child error is counted', async () => {
    const s = M.createState({});
    const deps = { spawn: cp.spawn, execPath: process.execPath, os };
    M.startScheduler(s, deps, { getParam: () => since, statements, intervalMs: 3600000,
      child: { dbPath: file, sqlitePath: require.resolve(SQLITE), childPath: CHILD, timeoutMs: 60000, nice: 10 } });
    assert.strictEqual(s.runNow(), 'started');
    assert.strictEqual(s.runNow(), 'busy or off');
    for (let i = 0; i < 200 && s.running; i++) await new Promise(r => setTimeout(r, 50));
    s.stop();
    assert.ok(s.result && s.result.rows.jobs.length === stock.videos, JSON.stringify(s.lastError));
    const bad = M.createState({});
    M.startScheduler(bad, deps, { getParam: () => since, statements, intervalMs: 3600000,
      child: { dbPath: path.join(dir, 'missing.db'), sqlitePath: require.resolve(SQLITE), childPath: CHILD, timeoutMs: 60000 } });
    bad.runNow();
    for (let i = 0; i < 200 && bad.running; i++) await new Promise(r => setTimeout(r, 50));
    bad.stop();
    assert.strictEqual(bad.result, null); assert.strictEqual(bad.runErrors, 1);
    const old = M.createState({ maxAgeMs: 1000 });
    old.result = { at: Date.now() - 5000, rows: {} };
    M.startScheduler(old, deps, { getParam: () => null, statements, intervalMs: 3600000, child: {} });
    old.tick(); old.stop();
    assert.strictEqual(old.result, null, 'stale result freed');
    const none = M.createState({});
    M.startScheduler(none, deps, { getParam: () => null, statements, intervalMs: 3600000, child: {} });
    assert.strictEqual(none.runNow(), 'not joined'); none.stop();
  });
  await t('child writes nothing (read-only connection)', () => {
    const st2 = [{ key: 'x', method: 'all', sql: "INSERT INTO channels VALUES (?) RETURNING 1" }];
    const r = cp.spawnSync(process.execPath, [CHILD], { input: JSON.stringify({ dbPath: file, statements: st2, param: 'z', sqlitePath: require.resolve(SQLITE) }) });
    assert.notStrictEqual(r.status, 0);
    assert.match(String(r.stderr), /readonly|read-only/i);
  });
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(pass + ' passed' + (process.exitCode ? ', FAILURES' : ''));
})();
