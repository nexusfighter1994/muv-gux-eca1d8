(async () => {
  // Runs one of the app's OWN settings handlers inside the API process with a small JSON body:
  //   TARGET 'general'  -> PATCH /api/settings            (stock handler, stock validation)
  //   TARGET 'custom'   -> PATCH /api/vf-custom/settings  (custom layer handler, its validation)
  // No login and no direct database write. Prints no settings content, only the fields that were sent.
  const TARGET = '__TARGET__';
  const BODY = __BODY__;
  let app = null;
  for (const h of process._getActiveHandles()) {
    if (!h || typeof h.listeners !== 'function') continue;
    let ls = []; try { ls = h.listeners('request'); } catch { continue; }
    for (const l of ls) if (typeof l === 'function' && (l._router || l.router)) app = l;
  }
  if (!app) return JSON.stringify({ ok: false, why: 'app not found' });
  const hits = [];
  const walk = (stack, prefix, depth) => {
    if (!Array.isArray(stack) || depth > 6) return;
    for (const layer of stack) {
      if (!layer) continue;
      if (layer.route) {
        const patch = layer.route.methods && layer.route.methods.patch;
        if (TARGET === 'general' && patch && layer.route.path === '/' && /api\\\/settings\\\/\?\(\?=/.test(prefix.slice(-60))) hits.push(layer);
        if (TARGET === 'custom' && patch && layer.route.path === '/api/vf-custom/settings') hits.push(layer);
      } else if (layer.handle && Array.isArray(layer.handle.stack)) walk(layer.handle.stack, prefix + ' > ' + String(layer.regexp), depth + 1);
    }
  };
  walk((app._router || app.router).stack, '', 0);
  if (hits.length !== 1) return JSON.stringify({ ok: false, why: 'route not unique', hits: hits.length });
  const stack = hits[0].route.stack;
  const handler = stack[stack.length - 1].handle;
  const out = { status: null, body: null };
  const base = TARGET === 'general' ? '/api/settings' : '/api/vf-custom/settings';
  const req = { method: 'PATCH', url: '/', originalUrl: base, baseUrl: base, path: '/', query: {}, params: {}, body: BODY, headers: {}, app, get() { return undefined; }, header() { return undefined; } };
  const res = { statusCode: 200, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; }, set() { return this; }, setHeader() { return this; }, getHeader() { return undefined; },
    json(body) { out.status = this.statusCode; out.body = body; this.headersSent = true; return this; },
    send(body) { out.status = this.statusCode; out.body = body; this.headersSent = true; return this; }, end() { this.headersSent = true; return this; } };
  let thrown = null, nextError = null;
  try { await handler(req, res, error => { nextError = error ? String(error.message || error).slice(0, 300) : 'next() without error'; }); } catch (e) { thrown = String(e && e.message || e).slice(0, 300); }
  const b = out.body && typeof out.body === 'object' ? out.body : null;
  const source = b && TARGET === 'custom' ? (b.settings || {}) : (b || {});
  const now = {};
  for (const key of Object.keys(BODY)) now[key] = source[key];
  return JSON.stringify({ ok: !thrown && !nextError && out.status === 200 && !(b && b.error), target: TARGET, httpStatus: out.status, thrown, nextError,
    error: b && b.error ? String(b.error).slice(0, 300) : null, now });
})()
