(() => {
  // 11.12.2026 owner: "Check die ram bremse ab schau das die zuteilung davor schon passiert? Is das moeglich?"
  // Frameshift renders reach the Home/pod routing only AFTER the server RAM gate admitted them with their full server
  // estimate (~1.8 GB); with ~12 GB of recent reservations the gate kept them out while Home sat idle. This pre-filter
  // admits a render-lane frameshift request that the RAM gate refused, while the Home PC has a free motion slot
  // (route slots - homeInFlight - recent pre-admits) and real MemAvailable >= minFreeMb; the route then sends it to
  // Home first. Knob /data/runtime/vf-remote-admit.json {enabled, minFreeMb, windowMs}. Way back:
  // globalThis.__vfRemoteAdmit.uninstall().
  const G = globalThis, fs = require("fs");
  if (G.__vfRemoteAdmit && G.__vfRemoteAdmit.installed) return "unchanged: already installed";
  const KNOB = "/data/runtime/vf-remote-admit.json";
  const cfg = () => { try { return { enabled: true, minFreeMb: 6144, windowMs: 30000, ...JSON.parse(fs.readFileSync(KNOB, "utf8")) }; } catch { return { enabled: true, minFreeMb: 6144, windowMs: 30000 }; } };
  const availMb = () => { try { const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8")); return m ? Number(m[1]) / 1024 : 0; } catch { return 0; } };
  const S = { installed: true, granted: [], stats: { allowed: 0, refusedNoSlot: 0, refusedRam: 0, since: new Date().toISOString() } };
  const homeFree = () => {
    try {
      const r = G.__vfFrameshiftRoute, s = typeof r.stats === "function" ? r.stats() : r.stats, caps = G.__vfHomeCapabilities;
      if (!caps || caps.ready !== true || Date.now() - caps.checkedAt > 20000) return 0;
      const slots = Number(s && s.limits && s.limits.slots) || 0;
      return Math.max(0, slots - (Number(s.homeInFlight) || 0));
    } catch { return 0; }
  };
  const decide = (req, res) => {
    try {
      if (!res || res === true || res.allowed !== false) return res;
      if (!req || req.lane !== "render" || req.key !== "frameshift") return res;
      const reason = res.wait && res.wait.reasonKey;
      if (reason !== "app_budget" && reason !== "live_headroom") return res;
      const c = cfg(); if (c.enabled === false) return res;
      const now = Date.now();
      while (S.granted.length && now - S.granted[0] > c.windowMs) S.granted.shift();
      if (homeFree() - S.granted.length <= 0) { S.stats.refusedNoSlot++; return res; }
      if (availMb() < c.minFreeMb) { S.stats.refusedRam++; return res; }
      S.granted.push(now); S.stats.allowed++; S.stats.lastAt = new Date(now).toISOString();
      return { allowed: true };
    } catch { return res; }
  };
  const inner = eCs;
  const w = function vfRemoteAdmit(...a) {
    const r = inner.apply(this, a);
    if (r && typeof r.then === "function") return Promise.resolve(r).then(v => decide(a[0], v));
    return decide(a[0], r);
  };
  for (const k of Object.keys(inner)) { try { w[k] = inner[k]; } catch { /* copy observers */ } }
  w.__vfRemoteAdmitInner = inner;
  eCs = w; Ynr(w);
  S.uninstall = () => { if (eCs === w) { eCs = inner; Ynr(inner); } S.installed = false; return "uninstalled"; };
  G.__vfRemoteAdmit = S;
  return "installed";
})()
