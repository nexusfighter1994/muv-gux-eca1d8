// 2026-12-22: v25m's pause rule for the RUNNING API (Runtime domain only, no restart). The running quotaSkipMs cannot be changed, so the
// TokenRouter entry itself reacts: when a call ends with http_403 (free allowance empty) or http_503 (model maintenance), its in-flight
// counter is raised for 10 / 5 min; the leg then hands over at once without a request (knob maxConcurrent). Every end of a pause asks again.
// Run in the container: node tokenrouter-pause-hot.mjs apply|undo|status
const mode = process.argv[2] || "status";
const list = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => { ws.onopen = r; });
const G = "vftrpause", own = async o => (await call("Runtime.getProperties", { objectId: o, ownProperties: true, objectGroup: G })).result;
const fn = await call("Runtime.evaluate", { expression: "globalThis.__vfSurplusModelKeys", objectGroup: G });
const sc = ((await own(fn.result.result.objectId)).internalProperties || []).find(p => p.name === "[[Scopes]]");
let mapId = null;
for (const s of (await own(sc.value.objectId)).result.filter(x => /^\d+$/.test(x.name))) {
  const v = (await own(s.value.objectId)).result.find(x => x.name === "extra" && x.value && x.value.className === "Map");
  if (v) { mapId = v.value.objectId; break; }
}
if (!mapId) { console.log("extra map not found"); process.exit(1); }
const run = function (mode) {
  const e = this.get("tokenrouter"), st = e && e.stats; if (!st) return "no tokenrouter leg";
  const P = globalThis.__vfTokenrouterPause;
  const show = p => JSON.stringify({ pauses: p.pauses, until: p.until ? new Date(p.until).toISOString() : null, last: p.last, inflight: e.inflight, ok: st.ok, busySkips: st.busySkips, exhausted: st.exhausted });
  if (mode === "status") return P ? show(P) : "not applied";
  if (mode === "undo") { if (!P) return "not applied"; const v = st.lastError; Object.defineProperty(st, "lastError", { value: v, writable: true, enumerable: true, configurable: true }); P.end(); delete globalThis.__vfTokenrouterPause; return "undone"; }
  if (P) return "already: " + show(P);
  const p = { pauses: 0, until: 0, last: null, timer: null, BLOCK: 1000 }; let value = st.lastError;
  p.end = () => { clearTimeout(p.timer); if (p.until) { e.inflight -= p.BLOCK; p.until = 0; } };
  Object.defineProperty(st, "lastError", { enumerable: true, configurable: true, get: () => value, set: v => {
    value = v; const ms = v === "http_403" ? 600000 : v === "http_503" ? 300000 : 0;
    if (!ms || p.until) return;
    p.until = Date.now() + ms; p.last = v; p.pauses++; e.inflight = (e.inflight || 0) + p.BLOCK; p.timer = setTimeout(p.end, ms); p.timer.unref?.();
  } });
  globalThis.__vfTokenrouterPause = p; return "applied: " + show(p);
};
const res = await call("Runtime.callFunctionOn", { objectId: mapId, functionDeclaration: run.toString(), arguments: [{ value: mode }], returnByValue: true });
console.log(res.result.exceptionDetails ? "EXC " + JSON.stringify(res.result.exceptionDetails).slice(0, 500) : res.result.result.value);
await call("Runtime.releaseObjectGroup", { objectGroup: G }); ws.close(); setTimeout(() => process.exit(0), 100);
