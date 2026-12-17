(() => {
  // openai-images-v3-hot.js (2026-12-17, owner: "Finde den weg das umzustellen! Auf 2.5"). Plain evaluate in the API.
  // Wraps globalThis.__vfOpenAIImages.render (the bundle calls it per request) so a non-transparent request on the
  // gpt-image-2 route uses the model from /data/runtime/vf-openai-images.json (module v3 chosenModels). The v2 renderer
  // already accepts gpt-image-2.5-flare as route model. After the next API start the v3 module does this natively.
  // Back: globalThis.__vfOpenAIImages.render = globalThis.__vfOpenAIImages.render.__orig
  const g = globalThis.__vfOpenAIImages;
  if (!g || typeof g.render !== 'function') return 'no renderer';
  if (g.render.__vfV3) return 'already wrapped';
  const { createRequire } = process.getBuiltinModule('node:module');
  const req = createRequire('/app/server/dist/vf-custom/');
  const file = req.resolve('./openai-images.cjs');
  delete req.cache[file];
  const mod = req('./openai-images.cjs');
  if (mod.VERSION !== 'openai-images-v3' || typeof mod.chosenModels !== 'function') return 'disk module is ' + mod.VERSION;
  const orig = g.render;
  const stats = { calls: 0, switched: 0, errors: 0 };
  const wrapped = function (args) {
    stats.calls += 1;
    try {
      const r = args && args.route;
      if (r && r.provider === 'openaiImages' && r.model === mod.MODEL && args.background !== 'transparent') {
        const refs = (Array.isArray(args.referenceImagePaths) ? args.referenceImagePaths.length : 0)
          + (Array.isArray(args.referenceImageUrls) ? args.referenceImageUrls.length : 0) > 0;
        const m = mod.chosenModels();
        const want = refs ? m.editModel : m.model;
        if (want !== r.model) {
          stats.switched += 1;
          return orig.call(this, Object.assign({}, args, { route: Object.assign({}, r, { model: want }) }));
        }
      }
    } catch (e) { stats.errors += 1; }
    return orig.apply(this, arguments);
  };
  wrapped.__vfV3 = true; wrapped.__orig = orig; wrapped.stats = stats;
  g.render = wrapped;
  return 'wrapped; knob now ' + JSON.stringify(mod.chosenModels());
})()
