(() => {
  // 2026-12-02 (owner: "Und statt openrouter will ich surplus nutzen inkl retries aber dieser key ..."): load
  // surplus-model-keys v11 from disk and re-wrap the live request (nde) and attempt (YXs) functions from their
  // .original, exactly like smk-hot10 did with the names of that image ($te/gis). Module scope (rp/hot-run.sh).
  const G = globalThis;
  const p = require.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs");
  const cached = require.cache[p];
  if (!cached) return "unchanged:module not cached";
  if (cached.exports.VERSION === "surplus-model-keys-v12b") return "unchanged:already v12b";
  if (typeof nde !== "function" || typeof nde.original !== "function" || typeof YXs !== "function" || typeof YXs.original !== "function") return "unchanged:wrappers missing";
  delete require.cache[p];
  const fresh = require(p);
  require.cache[p] = cached;
  if (fresh.VERSION !== "surplus-model-keys-v12b") return "unchanged:disk module is not v12b";
  const reqOrig = nde.original, attOrig = YXs.original;
  nde = fresh.wrapSurplusRequest(reqOrig);
  YXs = fresh.wrapAttempt(attOrig);
  G.__vfSurplusModelKeys = nde;
  for (const k of ["withConfiguredKeyRound", "withThirdKeyLeg", "withExtraKeyLegs", "readThirdKnob", "readExtraKnob", "extraStats", "thirdStats",
    "keyScope", "VERSION", "requestTrace", "marketDry", "withTokenFloor", "isMarketMiss", "SWAP", "SWAP_KINDS", "SWAP_DEFAULTS", "SWAP_MODELS", "SWAP_KEYS", "readSwapKnob",
    "swapStats", "hasVideoInput", "wrapSurplusRequest", "wrapAttempt", "wrapChainBuilder", "createKeyReader", "EXTRA_KEYS", "EXTRA_DEFAULTS"]) {
    if (k in fresh) cached.exports[k] = fresh[k];
  }
  G.__vfSurplusThird = { stats: fresh.extraStats, swap: fresh.swapStats };
  const knob = fresh.readSwapKnob();
  return "set:surplus keys v12b live, request " + nde.__vfSurplusModelKeys + ", attempt " + YXs.__vfSurplusAttempt
    + ", swap knob enabled " + knob.enabled + " models " + knob.models.join("/") + " keys " + knob.keys.join("/") + " untilSec " + knob.untilSec + " kinds " + (Array.isArray(knob.kinds) ? knob.kinds.join("/") : knob.kinds)
    + ", sixth key file " + (fresh.extraStats.sixth ? "tracked" : "?");
})()
