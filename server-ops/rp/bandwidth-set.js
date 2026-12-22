(async () => {
  // 2026-12-21 (owner: "Erhoehe upload auf 90 mbit", "Download auf 200"): runs the app's own handler of
  // PATCH /api/pc-boost/bandwidth (vf-custom pc-boost-api.mjs, owner-only route) in-process; the store writes
  // app_settings.pc_boost_bandwidth and the host limiter (host-pc-tunnel-limiter.service) applies it via tc.
  // __BODY__ is replaced by the caller, e.g. {"downMbit":200,"upMbit":90}.
  const BODY = __BODY__;
  let app = null;
  for (const h of process._getActiveHandles()) {
    if (!h || typeof h.listeners !== 'function') continue;
    let ls = []; try { ls = h.listeners('request'); } catch { continue; }
    for (const l of ls) if (typeof l === 'function' && (l._router || l.router)) app = l;
  }
  if (!app) return JSON.stringify({ ok: false, why: 'app not found' });
  let handler = null;
  const seen = [];
  const walk = (stack, depth) => {
    if (!Array.isArray(stack) || depth > 6) return;
    for (const layer of stack) {
      if (!layer) continue;
      if (layer.route) {
        if (/pc-boost\/bandwidth$/.test(String(layer.route.path)) && layer.route.methods) seen.push(Object.keys(layer.route.methods).join('+') + ' ' + layer.route.path);
        if (/pc-boost\/bandwidth$/.test(String(layer.route.path)) && layer.route.methods && layer.route.methods.patch) {
          // the route also carries requireOwner and publishBandwidthDefaults' withDefaults wrapper: take the update handler
          for (const l of layer.route.stack) {
            const src = String(l && l.handle);
            if (/\.update\s*\(\s*req\s*\.\s*body\s*\)/.test(src)) handler = l.handle;
            else seen.push('layer ' + (l && l.handle && l.handle.name) + ': ' + src.replace(/\s+/g, ' ').slice(0, 140));
          }
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) walk(layer.handle.stack, depth + 1);
    }
  };
  walk((app._router || app.router).stack, 0);
  if (typeof handler !== 'function') return JSON.stringify({ ok: false, why: 'handler not found', seen });
  if (typeof handler !== 'function') return JSON.stringify({ ok: false, why: 'handler not found' });
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set() { return this; }, setHeader() {} };
  await handler({ method: 'PATCH', body: BODY, headers: {}, query: {}, params: {} }, res);
  return JSON.stringify({ ok: out.status === 200, status: out.status, desired: out.body && out.body.desired, state: out.body && out.body.status });
})()
