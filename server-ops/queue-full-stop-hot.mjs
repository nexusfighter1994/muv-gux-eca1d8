// queue-full-stop-v1 (2026-12-22), for the RUNNING API (Runtime domain only, no restart). Whenever a video slot frees up the dispatcher walks
// through ALL waiting videos (145) and prepares every one twice, although the active-video limit refuses each start after the first: the
// main thread stands still for 2-4 s per finished video. Here the walk ends as soon as the limit (read from the start statement itself) is
// reached. Every video that starts goes through exactly the same steps as before. Permanent version: queue-full-stop-install.py.
// Run in the container: node queue-full-stop-hot.mjs measure|on|status|undo
const mode = process.argv[2] || "status";
const list = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => { ws.onopen = r; });
const run = function (mode) {
  const G = globalThis, K = "__vfQueueFullStop", H = G[K];
  if (mode === "status") return H ? JSON.stringify({ mode: H.mode, limit: H.limit, walks: H.walks.slice(-8) }) : "not applied";
  if (mode === "undo") { if (!H) return "not applied"; H.undo(); delete G[K]; return "undone"; }
  if (H) { H.mode = mode; return "mode " + mode; }
  const req = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs"), Database = req("better-sqlite3");
  const mem = new Database(":memory:"), proto = Object.getPrototypeOf(mem.prepare("SELECT 1")); mem.close();
  const all = proto.all, runs = proto.run, S = { mode, limit: null, seq: 0, walks: [] };
  const LIST = /^SELECT \* FROM queue_jobs\s+WHERE status = 'queued'\s+AND \(available_at IS NULL OR available_at <= @now\)\s+ORDER BY queued_at ASC, created_at ASC, id ASC$/;
  const START = /^UPDATE queue_jobs\s+SET status = 'running', started_at = @started_at[\s\S]*\(SELECT COUNT\(\*\) FROM queue_jobs WHERE status IN \('running', 'pausing'\)\) < (\d+)$/;
  const hit = new WeakMap(); // statement -> what it is; decided once per statement object
  proto.all = function (...a) {
    const rows = Reflect.apply(all, this, a), q = this.source;
    if (q.length > 260 || !Array.isArray(rows) || rows.length < 2 || !LIST.test(q)) return rows;
    const db = this.database, t0 = performance.now(), begin = S.seq;
    Object.defineProperty(rows, Symbol.iterator, { configurable: true, enumerable: false, value: function () {
      let i = 0, done = false; const w = { at: new Date().toISOString(), waiting: rows.length, walked: 0, ms: 0, stopped: false };
      const end = () => { if (!done) { done = true; w.walked = i; w.ms = Math.round(performance.now() - t0); S.walks.push(w); if (S.walks.length > 60) S.walks.shift(); } return { done: true, value: undefined }; };
      return { next() {
        if (done || i >= rows.length) return end();
        if (i > 0 && S.mode === "on" && S.seq > begin && S.limit > 0) {
          let n = 0; try { n = db.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE status IN ('running', 'pausing')").get().n; } catch { n = 0; }
          if (n >= S.limit) { w.stopped = true; return end(); }
        }
        return { done: false, value: rows[i++] };
      }, return() { end(); return { done: true, value: undefined }; }, [Symbol.iterator]() { return this; } };
    } });
    return rows;
  };
  proto.run = function (...a) {
    const q = this.source;
    if (q.length > 250 && q.length < 600 && q.startsWith("UPDATE queue_jobs")) {
      let v = hit.get(this); if (v === undefined) { const m = START.exec(q); v = m ? Number(m[1]) : 0; hit.set(this, v); }
      if (v) { S.limit = v; S.seq++; }
    }
    return Reflect.apply(runs, this, a);
  };
  const mine = [proto.all, proto.run];
  S.undo = () => { S.mode = "measure"; if (proto.all === mine[0]) proto.all = all; if (proto.run === mine[1]) proto.run = runs; };
  G[K] = S; return "applied, mode " + mode;
};
const res = await call("Runtime.evaluate", { expression: "(" + run.toString() + ")(" + JSON.stringify(mode) + ")", returnByValue: true });
console.log(res.result.exceptionDetails ? "EXC " + JSON.stringify(res.result.exceptionDetails).slice(0, 600) : res.result.result.value);
ws.close(); setTimeout(() => process.exit(0), 100);
