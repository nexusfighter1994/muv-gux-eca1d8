'use strict';
// Child of leaderboard-offload-v1: reads {dbPath, statements, param, sqlitePath} from stdin, runs every statement
// once with .all(param) on its own READ-ONLY connection and prints {at, ms, rows} as JSON. Writes nothing.
const chunks = [];
process.stdin.on('data', d => chunks.push(d));
process.stdin.on('end', () => {
  try {
    const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const Database = require(job.sqlitePath);
    const db = new Database(job.dbPath, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 30000');
    const t0 = Date.now();
    const at = Date.now();
    const rows = {};
    for (const s of job.statements) rows[s.key] = db.prepare(s.sql).all(job.param);
    db.close();
    process.stdout.write(JSON.stringify({ at, ms: Date.now() - t0, rows }));
  } catch (e) {
    process.stderr.write(String(e && e.stack || e));
    process.exitCode = 1;
  }
});
