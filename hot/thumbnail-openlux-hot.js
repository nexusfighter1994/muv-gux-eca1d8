(() => { // same as the tail hook of vf-thumbnail-fallback-fix-install.py; back: globalThis.__vfThumbnailFallbackFix.uninstall()
 const p = "/app/server/dist/vf-custom/vf-thumbnail-fallback-fix.cjs", req = process.getBuiltinModule("module").createRequire("/app/server/dist/index.mjs"); delete req.cache[p];
 const enabled = () => __vfCustom.modEnabled("openaiImages");
 req(p).install({ getMYn: () => Bso, setMYn: f => { Bso = f; }, getWFa: () => iWa, setWFa: f => { iWa = f; }, getOes: () => Sbs, setOes: f => { Sbs = f; },
  getImage: () => ({ render: oqn, http: eGa }), setImage: o => { oqn = o.render; eGa = o.http; },
  deps: { enabled, getCredential: (name, lane) => ct(name, { pipelineId: lane }), order: (lane, rows) => dT(lane, rows, op()), readModel: (lane, name) => ZD(cy(), lane, name).model, openluxEnabled: () => __vfCustom.modEnabled("thumbnailOpenlux") } });
 const rows = Bso({ kieAvailable: !!ct("kieai", { pipelineId: "thumbnails" })?.apiKey }); return "HOT " + JSON.stringify({ rows: rows.map(r => r.id + "/" + r.model), studio: iWa({}).map(r => r.id + "/" + r.model) }); })()
