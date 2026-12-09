(() => { const s = globalThis.__vfFrameBatch; if (!s) return "not installed";
  return JSON.stringify({ version: s.version, hot: s.hot, enabled: s.enabled, stats: s.stats, failStreak: [s.visionFailStreak, s.sheetFailStreak], disabledBy: s.disabledBy, lastError: s.lastError,
    gate: s.gate ? { active: s.gate.active(), queued: s.gate.queued(), waits: s.gate.stats.waits } : null }); })()
