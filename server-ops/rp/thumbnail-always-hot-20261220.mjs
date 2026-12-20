// 2026-12-20 (owner: thumbnails must always be made, "auch ohne referenz ... finde nen weg"): hot part of thumbnail-always-v1
// until the next API start (then the bundle hook wraps the set generator KZt itself, which also covers "regenerate").
// The running bundle's generator binding cannot be rebound without the Debugger domain, but the thumbnails STEP is a plain
// object ({name:"thumbnails", run}) in the bundle's module scope. Runtime domain only (nothing pauses):
//   1. [[Scopes]] of a bundle function on a global (globalThis.__vfOversizeChunk.orig) -> the module scope -> the step object
//   2. Runtime.callFunctionOn on it: wrap `run`. When the normal step made 0 thumbnails although thumbnails are wanted,
//      run the step again with the reference removed from the intake copy (title + script path), up to noRefRetries times,
//      waitSec between later tries. Knob /data/runtime/vf-thumbnail-always.json (enabled, noRefRetries, waitSec).
// Run inside the container:  node --input-type=module - apply|undo|stats < thumbnail-always-hot-20261220.mjs
const mode = process.argv[2] || "apply";
const list = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
await new Promise(r => { ws.onopen = r; });
const G = "vfthumbalways";
const done = async out => { console.log(out); await call("Runtime.releaseObjectGroup", { objectGroup: G }); ws.close(); setTimeout(() => process.exit(0), 100); };
const roots = ["globalThis.__vfOversizeChunk && globalThis.__vfOversizeChunk.orig", "globalThis.__vfPodOverflow && globalThis.__vfPodOverflow.orig"];
let stepId = null;
for (const expr of roots) {
  const fn = await call("Runtime.evaluate", { expression: expr, objectGroup: G });
  if (!fn.result?.result?.objectId) continue;
  const props = await call("Runtime.getProperties", { objectId: fn.result.result.objectId, ownProperties: true, objectGroup: G });
  const sc = (props.result.internalProperties || []).find(p => p.name === "[[Scopes]]");
  if (!sc) continue;
  const scopes = await call("Runtime.getProperties", { objectId: sc.value.objectId, ownProperties: true, objectGroup: G });
  for (const s of scopes.result.result.filter(x => /^\d+$/.test(x.name))) {
    const vars = await call("Runtime.getProperties", { objectId: s.value.objectId, ownProperties: true, objectGroup: G });
    for (const v of vars.result.result) {
      if (!v.value || v.value.type !== "object" || !v.value.objectId) continue;
      if (v.value.preview && !(v.value.preview.properties || []).some(p => p.name === "name" && p.value === "thumbnails")) continue;
      const chk = await call("Runtime.callFunctionOn", { objectId: v.value.objectId, functionDeclaration: "function(){return !!this&&this.name==='thumbnails'&&typeof this.run==='function'&&Object.keys(this).length<=3}", returnByValue: true });
      if (chk.result?.result?.value === true) { stepId = v.value.objectId; console.log("step found as " + v.name); break; }
    }
    if (stepId) break;
  }
  if (stepId) break;
}
if (!stepId) { await done("unchanged: thumbnails step object not found"); await new Promise(r => setTimeout(r, 500)); process.exit(1); }
const apply = function () {
  const step = this;
  if (step.run && step.run.__vfThumbAlwaysHot) return "unchanged: already wrapped " + JSON.stringify(step.run.stats);
  const fs = process.getBuiltinModule("node:fs");
  const KNOB = "/data/runtime/vf-thumbnail-always.json";
  const knob = () => { const o = { enabled: true, noRefRetries: 2, waitSec: 60 }; try { const r = JSON.parse(fs.readFileSync(KNOB, "utf8")); if (typeof r.enabled === "boolean") o.enabled = r.enabled; if (Number.isInteger(r.noRefRetries) && r.noRefRetries >= 0 && r.noRefRetries <= 5) o.noRefRetries = r.noRefRetries; if (Number.isFinite(r.waitSec) && r.waitSec >= 0 && r.waitSec <= 900) o.waitSec = r.waitSec; } catch {} return o; };
  const orig = step.run;
  const stats = { steps: 0, zero: 0, retried: 0, saved: 0, failedAll: 0, last: null };
  const wants = e => { const d = e?.priorResults?.intake; if (!d) return false; if (d.translation && d.translation.translateThumbnailText !== true) return false; if (d.generateThumbnail === false) return false; return true; };
  async function vfThumbAlwaysStep(e) {
    const res = await orig.call(this, e);
    stats.steps += 1;
    try {
      const cfg = knob();
      if (!cfg.enabled || !res || !Array.isArray(res.thumbnails) || res.thumbnails.length > 0 || !wants(e)) return res;
      stats.zero += 1;
      const intake = e.priorResults.intake;
      const emit = typeof e.emit === "function" ? e.emit : () => {};
      for (let i = 1; i <= cfg.noRefRetries; i += 1) {
        try { if (typeof e.checkAbort === "function") e.checkAbort(); } catch { return res; }
        if (i > 1 && cfg.waitSec > 0) await new Promise(r => setTimeout(r, cfg.waitSec * 1000));
        stats.retried += 1;
        emit({ level: "warn", step: "thumbnails", message: `Thumbnail safety net: the thumbnails step made 0 thumbnails — making them from the video title and script without the reference (try ${i} of ${cfg.noRefRetries}).` });
        const e2 = { ...e, priorResults: { ...e.priorResults, intake: { ...intake, referenceThumbnailUrl: "", referenceVideoUrl: "" } } };
        let r2 = null;
        try { r2 = await orig.call(this, e2); } catch (err) { stats.last = { at: new Date().toISOString(), jobId: e.jobId, error: String(err?.message || err).slice(0, 200) }; continue; }
        if (r2 && Array.isArray(r2.thumbnails) && r2.thumbnails.length > 0) {
          stats.saved += 1; stats.last = { at: new Date().toISOString(), jobId: e.jobId, try: i, count: r2.thumbnails.length };
          emit({ step: "thumbnails", message: `Thumbnail safety net: ${r2.thumbnails.length} thumbnail(s) made without the reference (try ${i}).` });
          return r2;
        }
      }
      stats.failedAll += 1;
    } catch (err) {
      stats.last = { at: new Date().toISOString(), error: String(err?.message || err).slice(0, 200) };
    }
    return res;
  }
  vfThumbAlwaysStep.__vfThumbAlwaysHot = true; vfThumbAlwaysStep.orig = orig; vfThumbAlwaysStep.stats = stats;
  step.run = vfThumbAlwaysStep;
  globalThis.__vfThumbAlwaysHot = { at: new Date().toISOString(), stats, step };
  return "wrapped thumbnails step";
};
const undo = function () { if (!this.run || !this.run.__vfThumbAlwaysHot) return "unchanged: not wrapped"; this.run = this.run.orig; delete globalThis.__vfThumbAlwaysHot; return "undone"; };
const stats = function () { return this.run && this.run.__vfThumbAlwaysHot ? JSON.stringify(this.run.stats) : "not wrapped"; };
const res = await call("Runtime.callFunctionOn", { objectId: stepId, functionDeclaration: ({ apply, undo, stats }[mode] || stats).toString(), returnByValue: true });
await done(res.result.exceptionDetails ? "EXC " + JSON.stringify(res.result.exceptionDetails).slice(0, 600) : res.result.result.value);
