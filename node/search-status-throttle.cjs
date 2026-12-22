'use strict';
// search-status-throttle-v1 (2026-12-20, owner: "Ja dann schau mit suche das problem und fixe es!")
//
// Problem: every image search task is polled once per SECOND by the API (Oio -> pollJob, intervalMs Rhs = 1e3:
// GET /api/tasks/<id>/status on the search client Oh). With a search backlog (20.12. 21:22Z: 422 waiting + 30 working)
// that is ~450 HTTP requests per second through the bundled undici parser and seven fetch wrappers on the API main
// thread: CPU profile 21:1xZ, ~12 % in the HTTP parser alone, loop busy 95-98 % (60-70 % before the backlog).
//
// Fix: Oh.request is wrapped. A status answer that is not final is reused for the same task for processingMs (task
// is running) or waitingMs (task still queued) instead of asking the search app again; final answers (completed,
// failed, expired, cancelled) and errors are never reused, so a result is seen at most processingMs later than now
// (tasks take 50-90 s). Everything else (POST search, results, cancel, health) passes unchanged.
// Off at runtime: globalThis.__vfSearchStatusThrottle.enabled = false; knob /data/runtime/vf-search-status-throttle.json
// {"enabled": true, "processingMs": 2000, "waitingMs": 5000} (read every 10 s).

const VERSION = 'search-status-throttle-v1';
const STATUS_RX = /^\/?api\/tasks\/([^/?#]+)\/status\/?$/;
const FINAL = new Set(['completed', 'failed', 'expired', 'cancelled', 'canceled', 'client_cancelled', 'client_timeout']);
const RUNNING = new Set(['processing', 'running', 'started', 'in_progress']);

function createState(opts = {}) {
  return {
    version: VERSION, enabled: opts.enabled !== false, installedAt: new Date().toISOString(),
    processingMs: opts.processingMs || 2000, waitingMs: opts.waitingMs || 5000, maxEntries: opts.maxEntries || 20000,
    calls: 0, statusCalls: 0, served: 0, passed: 0, errors: 0, statuses: {}, entries: 0,
  };
}

function wrapRequest(client, state, deps = {}) {
  if (!client || typeof client.request !== 'function') throw new Error('client.request missing');
  if (client.request.__vfSearchStatusThrottle) throw new Error('already wrapped');
  const now = deps.now || Date.now;
  const hadOwn = Object.prototype.hasOwnProperty.call(client, 'request');
  const previous = client.request;
  const cache = new Map(); // taskId -> { at, value }
  const prune = t => {
    for (const [k, v] of cache) if (t - v.at > 120000) cache.delete(k);
    if (cache.size > state.maxEntries) cache.clear();
  };
  const wrapped = function request(path, options) {
    state.calls += 1;
    const m = typeof path === 'string' && (!options || !options.method || String(options.method).toUpperCase() === 'GET') ? STATUS_RX.exec(path) : null;
    if (!m) return previous.apply(this, arguments);
    state.statusCalls += 1;
    const id = m[1];
    const t = now();
    if (state.enabled) {
      const hit = cache.get(id);
      if (hit && t - hit.at >= 0 && t - hit.at < hit.ttl && !(options && options.signal && options.signal.aborted)) {
        state.served += 1;
        return Promise.resolve(hit.value);
      }
    }
    state.passed += 1;
    return Promise.resolve(previous.apply(this, arguments)).then(value => {
      const st = value && typeof value === 'object' ? String(value.status || '') : '';
      state.statuses[st || '(none)'] = (state.statuses[st || '(none)'] || 0) + 1;
      if (!st || FINAL.has(st)) cache.delete(id);
      else {
        cache.set(id, { at: now(), value, ttl: RUNNING.has(st) ? state.processingMs : state.waitingMs });
        if (cache.size > 2000 && state.passed % 500 === 0) prune(now());
      }
      state.entries = cache.size;
      return value;
    }, err => { state.errors += 1; cache.delete(id); throw err; });
  };
  wrapped.__vfSearchStatusThrottle = VERSION;
  client.request = wrapped;
  state.prune = () => { prune(now()); state.entries = cache.size; return cache.size; };
  return () => {
    if (client.request !== wrapped) return false;
    if (hadOwn) client.request = previous; else delete client.request;
    cache.clear();
    return true;
  };
}

// Knob reader: applies enabled/processingMs/waitingMs from the runtime file every intervalMs.
function watchKnob(state, deps) {
  const read = () => {
    try {
      const k = JSON.parse(deps.fs.readFileSync(deps.file, 'utf8')) || {};
      if (typeof k.enabled === 'boolean') state.enabled = k.enabled;
      if (Number.isFinite(k.processingMs) && k.processingMs >= 0 && k.processingMs <= 30000) state.processingMs = k.processingMs;
      if (Number.isFinite(k.waitingMs) && k.waitingMs >= 0 && k.waitingMs <= 60000) state.waitingMs = k.waitingMs;
    } catch (e) { /* no knob = keep */ }
  };
  read();
  const timer = setInterval(read, deps.intervalMs || 10000);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

module.exports = { VERSION, STATUS_RX, FINAL, RUNNING, createState, wrapRequest, watchKnob };
