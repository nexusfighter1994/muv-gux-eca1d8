// 2026-12-20 (owner: "Mit weniger als 3 keinen neuen satz sondern nur das fehlende nachgenerieren"): hot install of
// globalThis.__vfThumbTopUp (thumbnail-always-v2 createTopUp) into the RUNNING API, Runtime domain only (nothing pauses).
// The bundle helpers ($oi, Ooi, St, Fc, Foi, L, ge, EV, Ioi, KZt in bundle 2026.12.08) are read from the module scope via the
// [[Scopes]] of a bundle function on a global and handed to createTopUp as arguments of Runtime.callFunctionOn.
// After the next API start the bundle hook /* vf-custom:thumbnail-topup-v1 */ installs the same object.
// Run inside the container:  node --input-type=module - apply|stats|start <jobId>|status <jobId> < thumbnail-topup-hot-20261220.mjs
const mode = process.argv[2] || "stats";
const arg = process.argv[3] || "";
const NAMES = { loadJob: "$oi", prior: "Ooi", emit: "St", parseSnapshot: "Fc", setDir: "Foi", db: "L", nowIso: "ge", ref: "EV", crypto: "Ioi", generator: "KZt" };
const list = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => { ws.onopen = r; });
const G = "vfthumbtopup";
const finish = async out => { console.log(out); await call("Runtime.releaseObjectGroup", { objectGroup: G }); ws.close(); setTimeout(() => process.exit(0), 100); };
if (mode !== "apply") {
  const expr = mode === "start" ? `JSON.stringify(globalThis.__vfThumbTopUp ? globalThis.__vfThumbTopUp.start(${JSON.stringify(arg)}) : "not installed")`
    : mode === "status" ? `JSON.stringify(globalThis.__vfThumbTopUp ? globalThis.__vfThumbTopUp.status(${JSON.stringify(arg)}) : "not installed")`
    : `JSON.stringify(globalThis.__vfThumbTopUp ? {stats: globalThis.__vfThumbTopUp.stats, runs: [...globalThis.__vfThumbTopUp.runs].map(([k, v]) => [k.slice(0, 8), v.status, v.error || v.result || null])} : "not installed")`;
  const r = await call("Runtime.evaluate", { expression: expr, returnByValue: true });
  await finish(r.result.result.value);
} else {
  const fn = await call("Runtime.evaluate", { expression: "globalThis.__vfOversizeChunk && globalThis.__vfOversizeChunk.orig", objectGroup: G });
  const props = await call("Runtime.getProperties", { objectId: fn.result.result.objectId, ownProperties: true, objectGroup: G });
  const sc = (props.result.internalProperties || []).find(p => p.name === "[[Scopes]]");
  const scopes = await call("Runtime.getProperties", { objectId: sc.value.objectId, ownProperties: true, objectGroup: G });
  const found = {};
  for (const s of scopes.result.result.filter(x => /^\d+$/.test(x.name))) {
    const vars = await call("Runtime.getProperties", { objectId: s.value.objectId, ownProperties: true, objectGroup: G });
    for (const v of vars.result.result) for (const [k, n] of Object.entries(NAMES)) if (v.name === n && v.value && v.value.objectId && !found[k]) found[k] = v.value.objectId;
  }
  const missing = Object.keys(NAMES).filter(k => !found[k]);
  if (missing.length) { await finish("unchanged: not in scope: " + missing.map(k => NAMES[k]).join(",")); }
  else {
    const keys = Object.keys(NAMES);
    const install = function (...vals) {
      const keys = ["loadJob", "prior", "emit", "parseSnapshot", "setDir", "db", "nowIso", "ref", "crypto", "generator"];
      const h = Object.fromEntries(keys.map((k, i) => [k, vals[i]]));
      const r = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
      const ta = r("/app/server/dist/vf-custom/thumbnail-always.cjs");
      if (typeof ta.createTopUp !== "function") return "unchanged: module has no createTopUp (" + ta.VERSION + ")";
      const old = globalThis.__vfThumbTopUp;
      if (old && [...old.runs.values()].some(x => x.status === "running")) return "unchanged: a top-up is running";
      globalThis.__vfThumbTopUp = ta.createTopUp({
        loadJob: e => h.loadJob(e), prior: e => h.prior(e), emit: e => h.emit(e), parseSnapshot: e => h.parseSnapshot(e),
        setDir: (a, b) => h.setDir(a, b), db: () => h.db, nowIso: () => h.nowIso(), ref: e => h.ref(e),
        uuid: () => h.crypto.randomUUID(), generator: a => h.generator(a),
      });
      const probe = h.loadJob("none-such-id");
      return "installed " + ta.VERSION + " | probe loadJob(missing) job=" + (probe && probe.job === undefined ? "undefined ok" : JSON.stringify(probe).slice(0, 80)) + " | db " + (typeof h.db.prepare);
    };
    const res = await call("Runtime.callFunctionOn", { objectId: found.generator, functionDeclaration: install.toString(), arguments: keys.map(k => ({ objectId: found[k] })), returnByValue: true });
    await finish(res.result.exceptionDetails ? "EXC " + JSON.stringify(res.result.exceptionDetails).slice(0, 600) : res.result.result.value);
  }
}
