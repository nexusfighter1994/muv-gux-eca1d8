'use strict';
// leaderboard-offload-v1 (2026-12-20, owner: "Dann beobachte wieso sie so brutal lange hing und fixe das dann!")
//
// Problem: once a day the leaderboard statistics (VBe -> tsi in dist/index.mjs) run nine synchronous better-sqlite3
// queries over usage_records / analytics_jobs on the API main thread. 20.12.2026 19:50:16-19:52:58Z the API stood
// still for 161.8 s (leaderboard_state membership 19:50:16Z = start, progress_sent 19:53:03Z = end); earlier 170-191 s.
//
// Fix: the same SQL text runs ~20 min before the daily recompute is due in a CHILD process (own read-only
// connection, nice 15), never on the API thread. The DB handle's prepare() is wrapped: when tsi prepares one of these
// exact statements with the same parameter and the child's result is fresh (<= maxAgeMs), a small statement stand-in
// returns the child's rows (.all/.get/.iterate). Anything else - other SQL, another parameter, no or old result, a
// child error - goes to the stock prepare unchanged, i.e. the old behaviour. The stock code still turns the rows into
// the values, unlocks and the progress it sends; only where the rows are read changes. The rows are at most
// maxAgeMs old (the stock cache itself is up to 24 h old).
//
// Off at runtime: globalThis.__vfLeaderboardOffload.enabled = false (stock path at once); off at start:
// /data/runtime/vf-leaderboard-offload.json {"enabled": false}.

const VERSION = 'leaderboard-offload-v1';

// The nine statements of tsi, found by content. method = how tsi reads them.
const KINDS = [
  { key: 'jobs', method: 'all', has: ['FROM analytics_jobs a LEFT JOIN queue_jobs q', 'a.completed_at >= ?'] },
  { key: 'avatar', method: 'all', has: ["u.provider = 'heygen2api'", 'GROUP BY u.model'] },
  { key: 'images', method: 'get', has: ['AS thumbnails', 'AS edits', "u.unit = 'images'"] },
  { key: 'imagesByTs', method: 'iterate', has: ['SELECT u.ts, SUM(u.quantity) AS n', 'GROUP BY u.ts', "u.unit = 'images'"] },
  { key: 'spend', method: 'get', has: ['AS gpu', 'AS llm', 'FROM usage_records WHERE cost IS NOT NULL'] },
  { key: 'cheap', method: 'get', has: ['unpriced', 'a.duration_seconds >= 600'] },
  { key: 'ebookUsage', method: 'get', has: ["job_id LIKE 'ebook:%'"] },
  { key: 'ebooks', method: 'get', has: ['FROM ebooks WHERE status IN'] },
  { key: 'channels', method: 'get', has: ['FROM channels WHERE created_at >= ?'] },
];

// Rebuilds the exact SQL texts from the source of tsi: its template literals (with ${esi} and ${S} filled in the way
// the function does) and the double-quoted strings it passes to its helper. Throws when anything does not fit; the
// caller then installs nothing. The runtime check is exact string equality, so a wrong rebuild only means "not served".
function extractStatements(source, esi) {
  if (typeof source !== 'string' || typeof esi !== 'string' || !esi) throw new Error('source or esi missing');
  const literals = [];
  const tick = /`([^`]*)`/g;
  let m;
  while ((m = tick.exec(source))) literals.push(m[1]);
  const quoted = [];
  const dq = /"((?:SELECT|select) [^"\\]*)"/g;
  while ((m = dq.exec(source))) quoted.push(m[1]);
  const sPart = literals.filter(t => t.startsWith("u.unit = 'images' AND ${esi}"));
  if (sPart.length !== 1) throw new Error('images filter literal found ' + sPart.length + ' times');
  const S = sPart[0].split('${esi}').join(esi);
  const fill = t => {
    const out = t.split('${esi}').join(esi).split('${S}').join(S);
    if (out.includes('${')) throw new Error('unknown interpolation left: ' + out.slice(out.indexOf('${'), out.indexOf('${') + 20));
    return out;
  };
  const texts = [...literals.filter(t => t !== sPart[0]).map(fill), ...quoted];
  const statements = [];
  for (const kind of KINDS) {
    const hits = texts.filter(t => kind.has.every(h => t.includes(h)));
    if (hits.length !== 1) throw new Error(kind.key + ' statement found ' + hits.length + ' times');
    statements.push({ key: kind.key, method: kind.method, sql: hits[0] });
  }
  return statements;
}

function createState(opts = {}) {
  return {
    version: VERSION, enabled: opts.enabled !== false, installedAt: new Date().toISOString(),
    // measured 20.12.: the child needs ~8 min at nice 15 under full load (466 s), the stock run 162 s on the API thread
    leadMs: opts.leadMs || 40 * 60000, maxAgeMs: opts.maxAgeMs || 90 * 60000, refreshMs: opts.refreshMs || 6 * 3600000,
    childTimeoutMs: opts.childTimeoutMs || 35 * 60000,
    // boot: the stock code computes once right after an API start anyway (that run sets lastRunAt); wait for it
    startDelayMs: opts.startDelayMs || 0,
    lastRunAt: opts.lastRunAt || null, result: null, running: null,
    served: 0, passed: 0, mismatchParam: 0, stale: 0, missing: 0, strictBlocks: 0,
    runs: 0, runErrors: 0, lastError: null, lastRun: null, strict: false,
  };
}

// Statement stand-in: the shape tsi uses (all/get/iterate), rows copied so the caller can't change the cache.
function standIn(rows) {
  const copy = () => rows.map(r => (r && typeof r === 'object' ? { ...r } : r));
  return {
    all: () => copy(),
    get: () => { const r = rows[0]; return r && typeof r === 'object' ? { ...r } : r; },
    iterate: () => copy()[Symbol.iterator](),
  };
}

// Wraps db.prepare (own property on the instance, the prototype stays as it is). Returns the uninstall function.
function wrapPrepare(db, statements, state) {
  if (!db || typeof db.prepare !== 'function') throw new Error('db.prepare missing');
  if (db.prepare.__vfLeaderboardOffload) throw new Error('already wrapped');
  const hadOwn = Object.prototype.hasOwnProperty.call(db, 'prepare');
  const previous = db.prepare;
  const bySql = new Map(statements.map(s => [s.sql, s]));
  const lengths = new Set(statements.map(s => s.sql.length));
  const looksLikeLeaderboard = sql => sql.includes('usage_records') || sql.includes('analytics_jobs')
    || sql.includes('FROM ebooks') || sql.includes('FROM channels');
  const wrapped = function prepare(sql) {
    if (typeof sql === 'string' && lengths.has(sql.length)) {
      const st = bySql.get(sql);
      if (st) {
        if (st.key === 'jobs') state.lastRunAt = Date.now();
        const real = () => previous.apply(this, arguments);
        if (!state.enabled) { state.passed += 1; return real(); }
        const res = state.result;
        if (!res || !res.rows || !Object.prototype.hasOwnProperty.call(res.rows, st.key)) { state.missing += 1; return strictOr(real); }
        if (Date.now() - res.at > state.maxAgeMs) { state.stale += 1; return strictOr(real); }
        const s = standIn(res.rows[st.key]);
        const check = fn => function (...args) {
          if (args.length === 1 && args[0] === res.param) { state.served += 1; return fn(); }
          state.mismatchParam += 1;
          if (state.strict) { state.strictBlocks += 1; throw new Error('leaderboard offload strict: parameter differs'); }
          return real()[st.method === 'iterate' ? 'iterate' : st.method](...args);
        };
        return { all: check(s.all), get: check(s.get), iterate: check(s.iterate) };
      }
    }
    if (state.strict && typeof sql === 'string' && looksLikeLeaderboard(sql)) {
      state.strictBlocks += 1;
      throw new Error('leaderboard offload strict: statement not served: ' + sql.slice(0, 80));
    }
    return previous.apply(this, arguments);
  };
  function strictOr(real) {
    if (state.strict) { state.strictBlocks += 1; throw new Error('leaderboard offload strict: no fresh result'); }
    state.passed += 1;
    return real();
  }
  wrapped.__vfLeaderboardOffload = VERSION;
  db.prepare = wrapped;
  return () => {
    if (db.prepare !== wrapped) return false;
    if (hadOwn) db.prepare = previous; else delete db.prepare;
    return true;
  };
}

// Runs the statements in a child process (deps.spawn = child_process.spawn). Resolves {at, param, rows, ms}.
function runChild(deps, { dbPath, statements, param, sqlitePath, childPath, timeoutMs, nice }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = deps.spawn(deps.execPath, [childPath], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '' } });
    try { if (nice && deps.os) deps.os.setPriority(child.pid, nice); } catch (e) { /* lower priority is a wish, not a must */ }
    const out = [], err = [];
    let done = false;
    const finish = (e, v) => { if (done) return; done = true; clearTimeout(timer); e ? reject(e) : resolve(v); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } finish(new Error('child timeout after ' + timeoutMs + ' ms')); }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => { if (err.length < 20) err.push(d); });
    child.on('error', e => finish(e));
    child.on('close', code => {
      if (code !== 0) return finish(new Error('child exit ' + code + ': ' + Buffer.concat(err).toString('utf8').slice(0, 300)));
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(out).toString('utf8'));
        if (!msg || !msg.rows || !Number.isFinite(msg.at)) throw new Error('no rows');
      } catch (e) { return finish(new Error('child output: ' + e.message)); }
      finish(null, { at: msg.at, param, rows: msg.rows, ms: Date.now() - started, childMs: msg.ms });
    });
    child.stdin.end(JSON.stringify({ dbPath, statements, param, sqlitePath }));
  });
}

// When a child run is due: ~leadMs before the next daily recompute (lastRunAt + floor), or every refreshMs while the
// time of the last recompute is unknown. Never two at once.
function due(state, now, floorMs) {
  if (!state.enabled || state.running) return false;
  const res = state.result;
  if (state.lastRunAt) {
    const start = state.lastRunAt + floorMs - state.leadMs;
    return now >= start && (!res || res.at < start);
  }
  if (state.startDelayMs > 0 && now - Date.parse(state.installedAt) < state.startDelayMs) return false;
  return !res || now - res.at > state.refreshMs;
}

// Starts the 60-s scheduler. getParam() = the "since" value tsi gets (membership joinedAt), null = not joined.
function startScheduler(state, deps, cfg) {
  let force = false;
  const tick = () => {
    let param = null;
    try { param = cfg.getParam(); } catch (e) { param = null; }
    const now = Date.now();
    // an old result is never served again: free its rows (~290k objects) instead of keeping them for a day
    if (state.result && now - state.result.at > state.maxAgeMs) state.result = null;
    if (!param) return 'not joined';
    let floorMs = 864e5;
    try { const f = cfg.getFloorMs && cfg.getFloorMs(); if (Number.isFinite(f) && f > 0) floorMs = f; } catch (e) { /* default */ }
    state.nextDueAt = state.lastRunAt ? new Date(state.lastRunAt + floorMs).toISOString() : null;
    if (state.running || !state.enabled) return 'busy or off';
    if (!force && !due(state, now, floorMs)) return 'not due';
    force = false;
    state.runs += 1;
    state.running = new Date(now).toISOString();
    runChild(deps, { ...cfg.child, statements: cfg.statements, param })
      .then(r => { state.result = r; state.lastRun = { at: new Date(r.at).toISOString(), ms: r.ms, childMs: r.childMs, rows: Object.fromEntries(Object.entries(r.rows).map(([k, v]) => [k, v.length])) }; })
      .catch(e => { state.runErrors += 1; state.lastError = String(e && e.message || e).slice(0, 300); })
      .finally(() => { state.running = null; });
    return 'started';
  };
  const timer = setInterval(tick, cfg.intervalMs || 60000);
  if (timer.unref) timer.unref();
  state.tick = tick;
  state.runNow = () => { force = true; const r = tick(); if (r !== 'started') force = false; return r; };
  state.stop = () => clearInterval(timer);
  return timer;
}

module.exports = { VERSION, KINDS, extractStatements, createState, wrapPrepare, runChild, due, startScheduler, standIn };
