(() => {
  // Read-only monitor inside the API process (2026-12-14, owner: find why the API gets slow with uptime).
  // No recurring inspector attach: it writes by itself. Every callback is wrapped, nothing here may throw.
  // 1) every 10 min one JSON line to <dir>/vf-api-mon.log: memory, heap spaces, GC counts and time, event-loop delay.
  // 2) sampling heap profile started now; at fixed hours a snapshot of "allocated since start and still alive"
  //    by allocation site goes to <dir>/heaplive-<stamp>/snap-<h>h.json. Sites that grow from snapshot to snapshot hold the memory.
  // Off: globalThis.__vfApiMon.stop()
  if (globalThis.__vfApiMon && globalThis.__vfApiMon.on) return 'already running since ' + globalThis.__vfApiMon.sinceIso;
  const ph = process.getBuiltinModule('node:perf_hooks'), v8 = process.getBuiltinModule('node:v8'), fs = process.getBuiltinModule('node:fs');
  const inspector = process.getBuiltinModule('node:inspector');
  // 2026-12-17: heap sampling is opt-in now (globalThis.__vfApiMonCfg = { hours: [...] } before installing). Its 24 h and 48 h
  // snapshots run on the API main thread and froze the API for 191 s (16.12. 13:12Z) and 170 s (17.12. 13:12Z); fixes-check
  // re-installs this monitor after every API start, so a default schedule would bring those freezes back.
  const cfg = Object.assign({ dir: '/data/runtime', lineMs: 600000, hours: [], hourMs: 3600000, interval: 524288 }, globalThis.__vfApiMonCfg || {});
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13) + 'Z';
  const M = { on: true, since: Date.now(), sinceIso: new Date().toISOString(), cfg, errors: 0, lastError: null, lines: 0, snaps: [], timers: [],
    gc: { major: 0, majorMs: 0, minor: 0, minorMs: 0, inc: 0, incMs: 0 } };
  const fail = e => { M.errors += 1; M.lastError = String((e && e.message) || e).slice(0, 200); };
  const K = ph.constants;
  try {
    M.obs = new ph.PerformanceObserver(list => { try { for (const e of list.getEntries()) { const k = e.detail ? e.detail.kind : e.kind, d = e.duration, g = M.gc;
      if (k === K.NODE_PERFORMANCE_GC_MAJOR) { g.major += 1; g.majorMs += d; } else if (k === K.NODE_PERFORMANCE_GC_MINOR) { g.minor += 1; g.minorMs += d; } else if (k === K.NODE_PERFORMANCE_GC_INCREMENTAL) { g.inc += 1; g.incMs += d; } } } catch (e) { fail(e); } });
    M.obs.observe({ entryTypes: ['gc'] });
    M.h = ph.monitorEventLoopDelay({ resolution: 20 }); M.h.enable(); M.elu = ph.performance.eventLoopUtilization();
  } catch (e) { fail(e); }
  const mb = x => Math.round(x / 1048576);
  M.read = () => {
    const mu = process.memoryUsage(), sp = {}; for (const s of v8.getHeapSpaceStatistics()) sp[s.space_name] = mb(s.space_used_size);
    const e2 = ph.performance.eventLoopUtilization(), d = ph.performance.eventLoopUtilization(e2, M.elu); M.elu = e2;
    const g = M.gc, h = M.h, r = x => Math.round(x / 1e5) / 10;
    const out = { t: new Date().toISOString(), upH: Math.round(process.uptime() / 36) / 100, rss: mb(mu.rss), heapUsed: mb(mu.heapUsed), heapTotal: mb(mu.heapTotal), external: mb(mu.external), arrayBuffers: mb(mu.arrayBuffers),
      old: sp.old_space, lo: sp.large_object_space, code: sp.code_space, young: sp.new_space,
      fullGc: g.major, fullGcS: Math.round(g.majorMs) / 1000, youngGc: g.minor, youngGcS: Math.round(g.minorMs) / 1000, incGcS: Math.round(g.incMs) / 1000,
      busy: Math.round(d.utilization * 1000) / 10, lagP50: r(h.percentile(50)), lagP99: r(h.percentile(99)), lagMax: r(h.max),
      release: globalThis.__vfBufferRelease ? globalThis.__vfBufferRelease.stats.released : null, errors: M.errors };
    M.gc = { major: 0, majorMs: 0, minor: 0, minorMs: 0, inc: 0, incMs: 0 }; h.reset();
    return out;
  };
  const line = () => { try { fs.appendFile(cfg.dir + '/vf-api-mon.log', JSON.stringify(M.read()) + '\n', e => { if (e) fail(e); else M.lines += 1; }); } catch (e) { fail(e); } };
  M.timers.push(setInterval(line, cfg.lineMs)); M.timers[0].unref();
  // heap sampling
  const snapDir = cfg.dir + '/heaplive-' + stamp;
  const key = cf => `${cf.functionName || '(anon)'} ${String(cf.url).split('/').slice(-2).join('/')}:${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
  const snapshot = hours => { try {
    M.session.post('HeapProfiler.getSamplingProfile', (err, res) => { try {
      if (err) return fail(err);
      const self = new Map(), paths = new Map(); let total = 0; const stack = [];
      const walk = node => { const k = key(node.callFrame), s = node.selfSize || 0; stack.push(k);
        if (s > 0) { self.set(k, (self.get(k) || 0) + s); total += s; const p = stack.slice(-8).join(' < '); let m = paths.get(k); if (!m) paths.set(k, m = new Map()); m.set(p, (m.get(p) || 0) + s); }
        for (const c of node.children || []) walk(c); stack.pop(); };
      walk(res.profile.head);
      const sites = [...self].sort((a, b) => b[1] - a[1]).slice(0, 80).map(([k, v]) => ({ site: k, bytes: v, paths: [...paths.get(k)].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([p, pv]) => [pv, p.slice(0, 700)]) }));
      const mu = process.memoryUsage();
      fs.writeFile(`${snapDir}/snap-${String(hours).padStart(2, '0')}h.json`, JSON.stringify({ at: new Date().toISOString(), hours, upH: process.uptime() / 3600, heapUsed: mu.heapUsed, rss: mu.rss, aliveSampled: total, sites }), e => { if (e) fail(e); else M.snaps.push(hours); });
      if (hours >= cfg.hours[cfg.hours.length - 1]) M.session.post('HeapProfiler.stopSampling', () => {});
    } catch (e) { fail(e); } });
  } catch (e) { fail(e); } };
  if (cfg.hours.length) try {
    fs.mkdirSync(snapDir, { recursive: true });
    M.session = new inspector.Session(); M.session.connect();
    M.session.post('HeapProfiler.startSampling', { samplingInterval: cfg.interval }, err => { if (err) fail(err); });
    for (const hrs of cfg.hours) { const t = setTimeout(() => snapshot(hrs), hrs * cfg.hourMs); t.unref(); M.timers.push(t); }
  } catch (e) { fail(e); }
  M.snapshot = snapshot; M.snapDir = snapDir;
  M.stop = () => { try { M.on = false; for (const t of M.timers) { clearInterval(t); clearTimeout(t); } if (M.obs) M.obs.disconnect(); if (M.h) M.h.disable(); if (M.session) { M.session.post('HeapProfiler.stopSampling', () => { try { M.session.disconnect(); } catch (e) {} }); } return 'stopped'; } catch (e) { fail(e); return 'stop failed'; } };
  globalThis.__vfApiMon = M;
  line();
  return 'installed, ' + (cfg.hours.length ? 'snapshots to ' + snapDir : 'no heap sampling') + ', errors ' + M.errors + (M.lastError ? ' ' + M.lastError : '');
})()
