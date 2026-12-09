'use strict';
// vf-custom:queue-actions-v1
// Runs the app's OWN per-video queue action (the handler behind POST /api/queue/:id/pause or /resume) from
// inside the API process, for code of the custom layer that has to pause a video (no-card-guard.cjs).
// Nothing is reimplemented and nothing is written to the database here: the stock handler does the work,
// exactly as when the owner presses Pause in the app.
//
// The handler is looked up in the running Express app: the route "/:id/<action>" under /api/queue whose
// last handler carries the app's own error text. If it cannot be identified without doubt, nothing is called.

const MARKER = { pause: 'Failed to pause video', resume: 'Failed to resume video' };
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function findApp(handles) {
  let app = null;
  for (const handle of handles || []) {
    if (!handle || typeof handle.listeners !== 'function') continue;
    let listeners = [];
    try { listeners = handle.listeners('request'); } catch { continue; }
    for (const listener of listeners) if (typeof listener === 'function' && (listener._router || listener.router)) app = listener;
  }
  return app;
}

function findHandler(app, action) {
  const marker = MARKER[action];
  if (!app || !marker) return null;
  const found = [];
  const walk = (stack, underQueue, depth) => {
    if (!Array.isArray(stack) || depth > 6) return;
    for (const layer of stack) {
      if (!layer) continue;
      if (layer.route) {
        if (underQueue && layer.route.path === '/:id/' + action && layer.route.methods && layer.route.methods.post) {
          const handlers = layer.route.stack || [];
          const last = handlers[handlers.length - 1];
          const source = String(last && last.handle);
          if (last && typeof last.handle === 'function' && source.includes(marker) && source.includes('.params.id')) found.push(last.handle);
        }
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, underQueue || /api\\\/queue/.test(String(layer.regexp)), depth + 1);
      }
    }
  };
  const router = app._router || app.router;
  walk(router && router.stack, false, 0);
  return found.length === 1 ? found[0] : null;
}

async function runQueueAction(jobId, action, { handles = () => process._getActiveHandles() } = {}) {
  if (!JOB_ID.test(String(jobId || '')) || !MARKER[action]) return { ok: false, why: 'bad arguments' };
  const app = findApp(handles());
  if (!app) return { ok: false, why: 'app not found' };
  const handler = findHandler(app, action);
  if (!handler) return { ok: false, why: 'handler not found' };
  const out = { status: null, body: null };
  const path = '/' + jobId + '/' + action;
  const req = { method: 'POST', url: path, originalUrl: '/api/queue' + path, baseUrl: '/api/queue', path, query: {}, params: { id: jobId }, body: {}, headers: {},
    get() { return undefined; }, header() { return undefined; } };
  const res = { statusCode: 200, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; }, set() { return this; }, setHeader() { return this; }, getHeader() { return undefined; },
    json(body) { out.status = this.statusCode; out.body = body; this.headersSent = true; return this; },
    send(body) { out.status = this.statusCode; out.body = body; this.headersSent = true; return this; }, end() { this.headersSent = true; return this; } };
  let thrown = null;
  try { await handler(req, res); } catch (e) { thrown = String((e && e.message) || e).slice(0, 300); }
  const body = out.body && typeof out.body === 'object' ? out.body : null;
  const error = body && body.error ? String(body.error).slice(0, 300) : null;
  return { ok: !thrown && out.status === 200 && !error, action, httpStatus: out.status, thrown, error };
}

async function pauseJob(jobId, options) {
  return (await runQueueAction(jobId, 'pause', options)).ok === true;
}

module.exports = { MARKER, findApp, findHandler, runQueueAction, pauseJob };
