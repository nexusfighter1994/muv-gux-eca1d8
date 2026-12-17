(async () => { const BODY = __BODY__;
  // Runs the app's own settings handler inside the API process: PATCH /api/settings, the same request the
  // Settings page sends. The handler does all checks itself; only the keys in BODY change.
  // Prints status, error and the new values of the keys sent, never the whole settings answer
  // (it can hold credential data). 17.12.2026: used to switch on Labs -> Storyblocks for the owner.
  if (!BODY || typeof BODY !== 'object' || Array.isArray(BODY) || !Object.keys(BODY).length) return JSON.stringify({ ok: false, why: 'empty body' });
  let app = null;
  for (const h of process._getActiveHandles()) {
    if (!h || typeof h.listeners !== 'function') continue;
    let ls = []; try { ls = h.listeners('request'); } catch { continue; }
    for (const l of ls) if (typeof l === 'function' && (l._router || l.router)) app = l;
  }
  if (!app) return JSON.stringify({ ok: false, why: 'app not found' });
  const handlers = [];
  const walk = (stack, prefix, depth) => {
    if (!Array.isArray(stack) || depth > 6) return;
    for (const layer of stack) {
      if (!layer) continue;
      if (layer.route) {
        if (layer.route.path === '/' && layer.route.methods && layer.route.methods.patch && /api\\\/settings(?![\w-])/.test(prefix)) handlers.push(layer.route.stack[layer.route.stack.length - 1].handle);
      } else if (layer.handle && Array.isArray(layer.handle.stack)) walk(layer.handle.stack, prefix + ' > ' + String(layer.regexp), depth + 1);
    }
  };
  walk((app._router || app.router).stack, '', 0);
  if (handlers.length !== 1) return JSON.stringify({ ok: false, why: 'settings PATCH handler not unique', found: handlers.length });
  const out = { status: null, body: null };
  const req = { method: 'PATCH', url: '/', originalUrl: '/api/settings', baseUrl: '/api/settings', path: '/', query: {}, params: {}, body: JSON.parse(JSON.stringify(BODY)),
    headers: { host: '127.0.0.1:8000', 'content-type': 'application/json' }, protocol: 'https', authUser: { role: 'owner' }, app,
    get(name) { const n = String(name).toLowerCase(); return n === 'host' ? '127.0.0.1:8000' : n === 'content-type' ? 'application/json' : undefined; }, header(name) { return this.get(name); } };
  const res = { statusCode: 200, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; }, set() { return this; }, setHeader() { return this; }, getHeader() { return undefined; },
    json(value) { out.status = this.statusCode; out.body = value; this.headersSent = true; return this; },
    send(value) { out.status = this.statusCode; out.body = value; this.headersSent = true; return this; }, end() { this.headersSent = true; return this; } };
  let thrown = null;
  try { await handlers[0](req, res, error => { thrown = error ? String(error.message || error).slice(0, 300) : 'next() without error'; }); } catch (e) { thrown = String(e && e.message || e).slice(0, 300); }
  for (let i = 0; i < 50 && out.status === null && !thrown; i++) await new Promise(r => setTimeout(r, 100));
  const error = out.body && out.body.error ? String(out.body.error).slice(0, 300) : null;
  const now = {};
  if (out.body && typeof out.body === 'object') for (const k of Object.keys(BODY)) now[k] = out.body[k] ?? (out.body.settings ? out.body.settings[k] : undefined);
  return JSON.stringify({ ok: !thrown && out.status === 200 && !error, httpStatus: out.status, why: thrown || error || null, now });
})()
