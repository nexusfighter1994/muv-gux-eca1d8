function (gH, reserve, demand, jobs, conf, limitOf, arg) {
  const L = this("render"), limit = limitOf("render"), out = { active: L.activeTotal, limit, byJob: [...L.activeByJob].map(([k, v]) => k.slice(0, 8) + ":" + v), byRes: [...L.activeByResource], mem: L.memoryBlocked, dormant: [...conf().dormantLanes] };
  const n = {}; for (const w of L.waiters) { const r = gH("render", w.jobId, limit, w.resourceKey, w.priority); const k = w.jobId.slice(0, 8) + " " + w.homeKind + " " + (r === null ? "darf" : r) + " reserviert " + reserve("render", w.priority); n[k] = (n[k] || 0) + 1; }
  out.waiters = Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 14);
  out.jobs = [...jobs].map(([k, j]) => k.slice(0, 8) + " prio " + String(j.priority).slice(0, 14) + " bedarf " + demand(j, "render") + " " + JSON.stringify(j.demand && j.demand.render || null) + " zuletzt vor " + Math.round((Date.now() - ((j.laneTouchedAt || {}).render || 0)) / 1000) + " s");
  return out;
}
