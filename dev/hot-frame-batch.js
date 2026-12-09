(() => { const G = globalThis; const p = "/app/server/dist/vf-custom/frame-batch.cjs";
  // Hot install of the single-pass picture extraction (2026-11-30), evaluated once inside the bundle's module scope
  // (rp/hot-run.sh). Rebinds the vision-frame function (Lx) and the contact-sheet function (mKe, as installed with
  // the sheet gate of custom.mjs) of image 2026.11.27.14. Each new path falls back to the function it wraps.
  // Off without restart: globalThis.__vfFrameBatch.enabled.vision = false / .enabled.sheet = false
  try {
    if (G.__vfFrameBatch) return "unchanged:already installed " + JSON.stringify(G.__vfFrameBatch.stats);
    if (typeof Lx !== "function" || typeof mKe !== "function" || typeof Je !== "function") return "set:ERR functions not in scope";
    const lx = String(Lx), mk = String(mKe);
    if (!lx.includes(".frame-${o}-${u}.jpg") || !lx.includes("maxEdge:r=640")) return "set:ERR Lx is not the function this was written for";
    if (!mk.includes("extractFrame")) return "set:ERR mKe is not the sheet function this was written for";
    if (typeof GQt !== "function" || typeof WQt !== "function" || !Array.isArray(xZ) || typeof I2 !== "number" || typeof R2 !== "number"
      || typeof J6n !== "string" || typeof hKe !== "string") return "set:ERR helper names not in scope or of another kind";
    if (GQt(640) !== ["scale=min(640", ",iw):min(640", ",ih):force_original_aspect_ratio=decrease"].join(String.fromCharCode(92)) || xZ.join(" ") !== "-pix_fmt yuvj420p -strict unofficial"
      || I2 !== 640 || R2 !== 360 || WQt(9).length !== 9) return "set:ERR helper values differ from the tested ones";
    const require = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
    const mod = require(p);
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
    const state = mod.createState();
    const run = a => Je(a);
    const stockVision = Lx, previousSheet = mKe;
    const vision = mod.wrapVision(stockVision, { run, scaleFilter: e => GQt(e), tail: [...xZ], fs, uuid: () => crypto.randomUUID(), missingCode: hKe, state });
    const gate = mod.createGate(16);
    const sheet = mod.wrapSheet(previousSheet, { run, times: t => WQt(t), cellWidth: () => I2, cellHeight: () => R2, layout: () => J6n, tail: [...xZ],
      fs, os, path, uuid: () => crypto.randomUUID(), gate, state });
    Lx = vision; mKe = sheet;
    state.hot = new Date().toISOString(); state.gate = { active: gate.active, queued: gate.queued, stats: gate.stats };
    G.__vfFrameBatch = state;
    return "set:installed " + mod.VERSION + " (bound: " + (Lx === vision) + "/" + (mKe === sheet) + ", layout " + J6n.length + " chars)";
  } catch (e) { return "set:ERR " + String(e && e.message || e).slice(0, 300); }
})()
