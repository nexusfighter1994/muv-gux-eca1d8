// 2026-12-19 (owner: "Nein muss hot gehen"): put the v25i free legs (megaseek, tenstorrent, sandbase; any leg of the disk module the running map lacks) and the Kie-Luna -> cli-proxy Terra
// swap into the RUNNING API without a restart and without the Debugger domain. Runtime domain only (nothing pauses):
//   1. read the [[Scopes]] of the live request wrapper (globalThis.__vfSurplusModelKeys) -> the running module's `extra` Map
//   2. Runtime.callFunctionOn on that Map: add the two new entries (taken from the v25i disk module's own map), then swap the
//      chain builder exports (withConfiguredKeyRound / withExtraKeyLegs) to v25i. The request/attempt wrappers stay the
//      running ones; they resolve every leg through the (now larger) Map.
// Run inside the container:  node --input-type=module - apply < free-legs-hot-20261219.mjs   (or "undo")
const mode = process.argv[2] || "apply";
const list = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => { ws.onopen = r; });
const G = "vffreelegs";
const fn = await call("Runtime.evaluate", { expression: "globalThis.__vfSurplusModelKeys", objectGroup: G });
const props = await call("Runtime.getProperties", { objectId: fn.result.result.objectId, ownProperties: true, objectGroup: G });
const sc = (props.result.internalProperties || []).find(p => p.name === "[[Scopes]]");
const scopes = await call("Runtime.getProperties", { objectId: sc.value.objectId, ownProperties: true, objectGroup: G });
let mapId = null;
for (const s of scopes.result.result.filter(x => /^\d+$/.test(x.name))) {
  const vars = await call("Runtime.getProperties", { objectId: s.value.objectId, ownProperties: true, objectGroup: G });
  const v = vars.result.result.find(x => x.name === "extra" && x.value && x.value.className === "Map");
  if (v) { mapId = v.value.objectId; break; }
}
if (!mapId) { console.log("unchanged:extra map not found"); process.exit(1); }
const apply = function () {
  const oldExtra = this;
  const r = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
  const p = r.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs");
  const cached = r.cache[p];
  if (!cached) return "unchanged:module not cached";
  const before = globalThis.__vfFreeLegsHot || null; // re-apply: add newer legs, take the newer builder, keep the first undo point
  delete r.cache[p]; let fresh;
  try { fresh = r(p); } finally { r.cache[p] = cached; }
  if (!fresh.__extra || !/^surplus-model-keys-v25[i-z]$/.test(fresh.VERSION)) return "unchanged:disk module is " + fresh.VERSION;
  const added = before ? [...before.added] : [], now = [];
  for (const k of fresh.__extra.keys()) if (!oldExtra.has(k)) { oldExtra.set(k, fresh.__extra.get(k)); added.push(k); now.push(k); }
  for (const k of (before ? before.added : [])) if (fresh.__extra.has(k)) oldExtra.set(k, fresh.__extra.get(k)); // our legs: take the disk version (endpoint/model changes)
  // v25k (20.12.): older legs keep their entry (key reader, stats) but take a changed effort table of the same endpoint
  const effortSet = [];
  for (const [k, e] of oldExtra) {
    const f = fresh.__extra.get(k);
    if (!f || !e || !e.endpoint || !f.endpoint || e.endpoint.url !== f.endpoint.url || e.endpoint.model !== f.endpoint.model) continue;
    if (JSON.stringify(e.endpoint.effort) !== JSON.stringify(f.endpoint.effort)) { e.endpoint = f.endpoint; effortSet.push(k); }
  }
  const cur = cached.exports.withConfiguredKeyRound;
  const prev = before ? before.prev : (cur && cur.__vfKieLuna ? cur.original : cur);
  const prevLegs = before ? before.prevLegs : cached.exports.withExtraKeyLegs;
  cached.exports.withConfiguredKeyRound = fresh.withConfiguredKeyRound;
  cached.exports.withExtraKeyLegs = fresh.withExtraKeyLegs;
  globalThis.__vfKieLuna = { stats: fresh.kieLunaStats, at: new Date().toISOString(), live: fresh.VERSION + " chain builder" };
  globalThis.__vfFreeLegsHot = { at: new Date().toISOString(), added, prev, prevLegs, freshStats: fresh.extraStats };
  const probe = fresh.withConfiguredKeyRound([{ provider: "surplus", id: "surplus", model: "gpt-6-luna", effort: "medium" }], { pipeline: "scripts" });
  const vis = fresh.withConfiguredKeyRound([{ provider: "surplus", id: "surplus", model: "deepseek-v4.1-flash", effort: "high" }], { pipeline: "vision" });
  return "set: effort " + (effortSet.join("+") || "-") + " | added now " + (now.join("+") || "-") + " (all " + added.join("+") + ")" + ", map " + oldExtra.size + " | luna text: " + probe.map(l => l.surplusKey || l.provider).join(">") + " | vision: " + vis.map(l => l.surplusKey || l.provider).join(">");
};
const undo = function () {
  const h = globalThis.__vfFreeLegsHot; if (!h) return "unchanged:not applied";
  const r = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
  const cached = r.cache[r.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs")];
  for (const k of h.added) this.delete(k);
  cached.exports.withConfiguredKeyRound = h.prev; cached.exports.withExtraKeyLegs = h.prevLegs;
  delete globalThis.__vfFreeLegsHot; return "undone, map " + this.size;
};
const res = await call("Runtime.callFunctionOn", { objectId: mapId, functionDeclaration: (mode === "undo" ? undo : apply).toString(), returnByValue: true });
console.log(res.result.exceptionDetails ? "EXC " + JSON.stringify(res.result.exceptionDetails).slice(0, 600) : res.result.result.value);
await call("Runtime.releaseObjectGroup", { objectGroup: G });
ws.close(); setTimeout(() => process.exit(0), 100);
