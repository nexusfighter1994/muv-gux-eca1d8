(() => { const s = globalThis.__vfLeaderboardDaily; if (!s) return "not installed";
  return JSON.stringify({ version: s.version, enabled: s.enabled, floorH: s.floorMs / 3600000, served: s.served, passed: s.passed, errors: s.errors, lastError: s.lastError, installedAt: s.installedAt, lastPassedAt: s.lastPassedAt, cacheAgeS: s.cacheAgeS() }); })()
