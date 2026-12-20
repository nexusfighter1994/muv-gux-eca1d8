(() => {
  // openai-images-v4-hot.js (2026-12-19, owner: "Openai original macht ... normale gpt 2 image statt 2.5 fixe das"). Plain evaluate.
  // Wraps globalThis.__vfOpenAIImages.render (the running v3 renderer): an edit with reference images on the gpt-image-2 route
  // goes out with the knob's editModelTry (gpt-image-2.5-flare) first; if OpenAI refuses that model (400/404 naming the model)
  // the same edit runs once more unchanged (v3 -> editModel gpt-image-2) and 2.5 edits pause 6 h (shared state of the v4 module).
  // After the next API start the v4 module does this natively. Back: globalThis.__vfOpenAIImages.render = ...render.__orig
  const g = globalThis.__vfOpenAIImages;
  if (!g || typeof g.render !== 'function') return 'no renderer';
  if (g.render.__vfV4) return 'already wrapped';
  const { createRequire } = process.getBuiltinModule('node:module');
  const req = createRequire('/app/server/dist/vf-custom/');
  const file = req.resolve('./openai-images.cjs');
  const keep = req.cache[file];
  delete req.cache[file];
  let mod; try { mod = req('./openai-images.cjs'); } finally { if (keep) req.cache[file] = keep; }
  if (mod.VERSION !== 'openai-images-v4') return 'disk module is ' + mod.VERSION;
  const orig = g.render;
  const stats = { edits: 0, tried: 0, refused: 0, errors: 0 };
  const wrapped = async function (args) {
    const r = args && args.route;
    const refs = (Array.isArray(args?.referenceImagePaths) ? args.referenceImagePaths.length : 0)
      + (Array.isArray(args?.referenceImageUrls) ? args.referenceImageUrls.length : 0) > 0;
    if (!(r && r.provider === 'openaiImages' && r.model === mod.MODEL && args.background !== 'transparent' && refs)) return orig.apply(this, arguments);
    stats.edits += 1;
    let m; try { m = mod.chosenModels(); } catch { stats.errors += 1; return orig.apply(this, arguments); }
    if (!m.editModelTry || m.editModelTry === m.editModel || Date.now() < mod.editTry.offUntil) return orig.apply(this, arguments);
    stats.tried += 1;
    try {
      return await orig.call(this, Object.assign({}, args, { route: Object.assign({}, r, { model: m.editModelTry }) }));
    } catch (error) {
      if (!mod.modelRejected(error)) throw error;
      stats.refused += 1; mod.editTry.offUntil = Date.now() + 6 * 3600000;
      return orig.apply(this, arguments);
    }
  };
  wrapped.__vfV4 = true; wrapped.__orig = orig; wrapped.stats = stats;
  g.render = wrapped;
  return 'wrapped; knob now ' + JSON.stringify(mod.chosenModels());
})()
