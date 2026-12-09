(() => { const G = globalThis;
  // Hot (2026-11-30): the leaderboard statistics are recomputed at most once per 24 h instead of every 3 h.
  // K$e() -> uWo() runs six synchronous scans of usage_records on the API main thread (82-96 s standstill each time,
  // 09:01, 12:03, 15:04, 18:06, 21:08Z on 30.11.). Only the cadence changes: the values, the unlock records and what
  // is sent to the leaderboard are still made by the stock code. A caller that asks for {fresh: true} still gets a
  // fresh computation. Evaluated once inside the bundle's module scope (rp/hot-run.sh).
  // Off without restart: globalThis.__vfLeaderboardDaily.enabled = false   Floor: .floorMs (milliseconds)
  try {
    if (G.__vfLeaderboardDaily) return "unchanged:already installed " + JSON.stringify({ served: G.__vfLeaderboardDaily.served, passed: G.__vfLeaderboardDaily.passed });
    if (typeof K$e !== "function") return "set:ERR K$e is not a function";
    const src = String(K$e);
    if (!src.includes("leaderboard-dirty-floor-v1") || !src.includes("Mht.value") || !src.includes("fresh:e=!1")) return "set:ERR K$e is not the function this was written for";
    try { void Mht; } catch (e) { return "set:ERR cache variable not in scope"; }
    const stock = K$e;
    const state = { version: "leaderboard-daily-v1", enabled: true, floorMs: 24 * 60 * 60000, served: 0, passed: 0, errors: 0,
      lastError: null, installedAt: new Date().toISOString(), lastPassedAt: null };
    const wrapped = async function (options) {
      try {
        if (state.enabled && !(options && options.fresh) && Mht && Mht.value && Number.isFinite(Mht.at)
          && Date.now() - Mht.at < state.floorMs) { state.served += 1; return Mht.value; }
      } catch (error) { state.errors += 1; state.lastError = String((error && error.message) || error).slice(0, 200); }
      state.passed += 1; state.lastPassedAt = new Date().toISOString();
      return stock.apply(this, arguments);
    };
    K$e = wrapped;
    state.cacheAgeS = () => { try { return Mht ? Math.round((Date.now() - Mht.at) / 1000) : null; } catch (e) { return null; } };
    G.__vfLeaderboardDaily = state;
    return "set:installed " + state.version + " (bound: " + (K$e === wrapped) + ", cache age " + state.cacheAgeS() + " s)";
  } catch (e) { return "set:ERR " + String(e && e.message || e).slice(0, 300); }
})()
