(() => {
  // v25h hot (2026-12-18): install the Surplus dry-market status hook from the disk module, below the OpenAI-images guard
  const G = globalThis;
  const WANT = "surplus-model-keys-v25h";
  if (G.__vfSurplusMarketStatus) return "unchanged:already installed " + G.__vfSurplusMarketStatus.version;
  const { createRequire } = process.getBuiltinModule("node:module");
  const req = createRequire("/app/server/dist/index.mjs");
  const p = req.resolve("/app/server/dist/vf-custom/surplus-model-keys.cjs");
  const cached = req.cache[p];
  delete req.cache[p];
  let fresh;
  try { fresh = req(p); } finally { if (cached) req.cache[p] = cached; else delete req.cache[p]; }
  if (fresh.VERSION !== WANT) return "unchanged:disk module is " + fresh.VERSION;
  let gmod = null;
  try { gmod = req.cache[req.resolve("/app/server/dist/vf-custom/openai-images-only.cjs")]?.exports || null; } catch { gmod = null; }
  const top = G.fetch, old = G.__vfOpenAIImagesOnly;
  if (top && top.__vfOpenAIImagesOnly && typeof top.original === "function" && old && gmod && typeof gmod.wrap === "function") {
    const mine = fresh.withMarketMissStatus(top.original);
    G.fetch = gmod.wrap(mine, old.stats);
    fresh.marketStatusStats.installedAt = new Date().toISOString();
    G.__vfSurplusMarketStatus = fresh.marketStatusStats;
    return "set:under the OpenAI guard; top " + G.fetch.__vfOpenAIImagesOnly + " > " + G.fetch.original.__vfMarketMissStatus + " > raw " + (G.fetch.original.original === top.original);
  }
  fresh.installMarketMissStatus(G);
  return "set:on top " + G.fetch.__vfMarketMissStatus + " (guard " + !!(top && top.__vfOpenAIImagesOnly) + ", guard module " + !!gmod + ")";
})()
