(() => {
  // 2026-12-19 (owner: "Thumbnail Pruefung einfach ueber cli proxy machen"): wrap the LIVE module export withConfiguredKeyRound
  // with kieLunaToCliProxy from the disk module (v25i). Only that pure function is taken from the disk module; every other
  // live function (request/attempt wrappers, extra legs) stays the running version.
  const G = globalThis;
  const r = process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
  const p = r.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs");
  const cached = r.cache[p];
  if (!cached) return "unchanged:module not cached";
  const cur = cached.exports.withConfiguredKeyRound;
  if (cur && cur.__vfKieLuna) return "unchanged:already wrapped";
  delete r.cache[p];
  let fresh;
  try { fresh = r(p); } finally { r.cache[p] = cached; }
  if (typeof fresh.kieLunaToCliProxy !== "function") return "unchanged:disk module has no kieLunaToCliProxy (" + fresh.VERSION + ")";
  const wrapped = function (...a) { return fresh.kieLunaToCliProxy(cur.apply(this, a)); };
  wrapped.__vfKieLuna = true; wrapped.original = cur;
  cached.exports.withConfiguredKeyRound = wrapped;
  G.__vfKieLuna = { stats: fresh.kieLunaStats, at: new Date().toISOString(), live: cached.exports.VERSION };
  const probe = cached.exports.withConfiguredKeyRound([{ provider: "surplus", id: "surplus", model: "deepseek-v4.1-flash", effort: "low" }, { provider: "openrouter", id: "openrouter", model: "google/gemini-3-flash-preview" }, { provider: "kieai", id: "kieai", model: "gpt-6-luna", effort: "low" }], { pipeline: "vision" });
  fresh.kieLunaStats.swapped = 0; fresh.kieLunaStats.chains = 0;
  return "set:live " + cached.exports.VERSION + ", probe tail " + probe.slice(-2).map(l => (l.surplusKey || l.provider) + ":" + l.model).join(" > ") + ", legs " + probe.length;
})()
