(() => {
  // 2026-12-07 (owner: "Hier der key los teste einmal lmm and bision calls und stell es dann vor surplus. Go!"): load
  // surplus-model-keys v13 (Openference free DeepSeek-V4.1-Flash-1017 leg in front of Surplus, max 5 in flight,
  // 429 -> skip without retries) from disk and re-wrap nde/YXs from their .original, like smk-hot12b.
  const G = globalThis;
  const WANT = "surplus-model-keys-v13";
  const p = require.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs");
  const cached = require.cache[p];
  if (!cached) return "unchanged:module not cached";
  if (cached.exports.VERSION === WANT) return "unchanged:already v13";
  if (typeof nde !== "function" || typeof nde.original !== "function" || typeof YXs !== "function" || typeof YXs.original !== "function") return "unchanged:wrappers missing";
  delete require.cache[p];
  const fresh = require(p);
  require.cache[p] = cached;
  if (fresh.VERSION !== WANT) return "unchanged:disk module is " + fresh.VERSION;
  const before = cached.exports.VERSION;
  const reqOrig = nde.original, attOrig = YXs.original;
  nde = fresh.wrapSurplusRequest(reqOrig);
  YXs = fresh.wrapAttempt(attOrig);
  G.__vfSurplusModelKeys = nde;
  for (const k of ["withConfiguredKeyRound", "withThirdKeyLeg", "withExtraKeyLegs", "readThirdKnob", "readExtraKnob", "extraStats", "thirdStats",
    "keyScope", "VERSION", "requestTrace", "marketDry", "withTokenFloor", "isMarketMiss", "SWAP", "SWAP_KINDS", "SWAP_DEFAULTS", "SWAP_MODELS", "SWAP_KEYS", "readSwapKnob",
    "swapStats", "hasVideoInput", "wrapSurplusRequest", "wrapAttempt", "wrapChainBuilder", "createKeyReader", "EXTRA_KEYS", "EXTRA_DEFAULTS",
    "isTooLarge", "shrinkImageMessages", "OPENFERENCE", "OPENFERENCE_KEY", "toEndpoint", "quotaSkipMs"]) {
    if (k in fresh) cached.exports[k] = fresh[k];
  }
  G.__vfSurplusThird = { stats: fresh.extraStats, swap: fresh.swapStats };
  const probe = fresh.withConfiguredKeyRound([{ provider: "surplus", id: "surplus", model: "gpt-5.6-luna", effort: "medium" }]);
  return "set:surplus keys " + before + " -> " + fresh.VERSION + ", request " + nde.__vfSurplusModelKeys + ", attempt " + YXs.__vfSurplusAttempt
    + ", luna chain legs " + probe.map(l => l.surplusKey || l.provider).join(">");
})()
