'use strict';
// Render-authorization retry for the steps of a chunk that come after its segments
// (2026-11-30, owner: "Schau ob man bei dem lizenz was machen kann ... schau ob du das implimentieren kannst").
//
// What happened: when the app cannot renew a video's render authorization (one request to the licence
// server fails or times out), that video is locked out for at least three minutes: every step that needs
// the authorization answers "Render authorization is temporarily unavailable ... retry shortly".
// Segments wait and try again (the app's own dispatcher, plus auth-retry.cjs). The steps of a chunk that
// come AFTER its segments do not: the chunk is rejected, the video goes on with its other chunks and only
// fails when the whole chunkRender step has ended - with "N chunk(s) failed - Render authorization is
// temporarily unavailable" at 193/194 or 220/221. The app then queues it again. On 2026-11-30 that hit
// eight videos (chunk 90 of 259d287d was rejected at 07:14Z and failed the video at 08:28Z).
//
// What this does: it wraps the function that works on one chunk. When it ends with exactly that transient
// authorization error and all segments of the chunk are already rendered, the chunk waits until the app
// says the authorization may be asked again and then runs once more (it picks up its stored plan and
// segments, the same way the app's own retry of the video does - only at once and for this chunk alone).
// Nothing is bypassed: every new run goes through the app's normal authorization and only gets through
// when the app grants it. A denied authorization, a paused or stopped video and every other error pass
// through unchanged.
// Hot knob: /data/runtime/vf-chunk-auth-retry.json
//   {"enabled": true, "maxWaitMinutes": 30, "minDelaySec": 30, "maxDelaySec": 240, "marginSec": 5}
const fs = require('node:fs');

const VERSION = 1;
// Diagnostics added 2026-12-01: at the first real lockout after the install (video a0e25eae, 05:29-05:33Z, nine
// chunks stopped right after "cinematic transition(s) baked") no counter of this wrapper moved although the
// chunk worker binding was the wrapper. So the wrapper now also counts its calls and, for an error it does NOT
// take as the transient authorization error although the text says so, remembers the SHAPE of that error
// (names, flags and property names only - no values, no licence data). Nothing about waiting has changed.
const DIAG = '20261201';
const FILE = '/data/runtime/vf-chunk-auth-retry.json';
const DEFAULTS = Object.freeze({ enabled: true, maxWaitMinutes: 30, minDelaySec: 30, maxDelaySec: 240, marginSec: 5 });
const TEXT = /\bauthorization_unavailable\b|Render authorization is temporarily unavailable/i;
const STOP_NAMES = new Set(['PipelineCanceledError', 'PipelineSupersededError', 'PipelinePausedError']);
const SLICE_MS = 5000;
const MAX_NODES = 50;

function readConfig(file = FILE, readFile = fs.readFileSync) {
  let raw = {};
  try { raw = JSON.parse(readFile(file, 'utf8')) || {}; } catch { raw = {}; }
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const key of ['maxWaitMinutes', 'minDelaySec', 'maxDelaySec']) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value > 0 ? value : DEFAULTS[key];
  }
  const margin = Number(cfg.marginSec);
  cfg.marginSec = Number.isFinite(margin) && margin >= 0 ? margin : DEFAULTS.marginSec;
  if (cfg.maxDelaySec < cfg.minDelaySec) cfg.maxDelaySec = cfg.minDelaySec;
  cfg.enabled = cfg.enabled !== false;
  return cfg;
}

// A video that is being paused, stopped or replaced must not be held here.
function isStop(error) {
  return !!error && typeof error === 'object'
    && (error.pauseRun === true || error.abortRun === true || STOP_NAMES.has(String(error.name || '')));
}

// The transient "authorization unavailable" error anywhere in the error (cause, causes, errors), as
// { retryAt } with the latest time the app named; null for everything else.
function findAuth(error) {
  if (!error || isStop(error)) return null;
  const queue = [error];
  const seen = new Set();
  let found = false;
  let retryAt = null;
  while (queue.length > 0 && seen.size < MAX_NODES) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (isStop(node)) return null;
    const isAuth = node.code === 'authorization_unavailable' || node.name === 'RenderAuthorizationUnavailableError';
    if (isAuth && node.retryable === false) return null;
    if (isAuth) {
      found = true;
      const at = Date.parse(String(node.retryAt || ''));
      if (Number.isFinite(at) && (retryAt === null || at > retryAt)) retryAt = at;
    }
    queue.push(node.cause);
    for (const list of [node.causes, node.errors]) if (Array.isArray(list)) queue.push(...list);
  }
  if (!found && typeof error === 'object' && error.retryable !== false && TEXT.test(String(error.message || ''))) found = true;
  return found ? { retryAt } : null;
}

// The shape of an error for the diagnostics: class, name, code, the flags this module looks at and the NAMES of
// its own properties, along the cause chain (at most 3 deep). Values other than short name/code strings and
// booleans are never copied.
function shape(error, depth = 0) {
  if (!error || typeof error !== 'object') return typeof error;
  if (depth > 3) return 'deeper';
  const cut = value => (typeof value === 'string' ? value.slice(0, 60) : (typeof value === 'boolean' || value == null ? value : typeof value));
  const out = { ctor: error.constructor && error.constructor.name ? String(error.constructor.name).slice(0, 60) : null,
    name: cut(error.name), code: cut(error.code), retryable: cut(error.retryable), pauseRun: cut(error.pauseRun),
    abortRun: cut(error.abortRun), stop: isStop(error), hasRetryAt: error.retryAt != null,
    textMatches: TEXT.test(String(error.message || '')), keys: Object.keys(error).slice(0, 16).map(key => String(key).slice(0, 40)) };
  if (error.cause) out.cause = shape(error.cause, depth + 1);
  for (const name of ['causes', 'errors']) if (Array.isArray(error[name])) out[name] = error[name].slice(0, 3).map(item => shape(item, depth + 1));
  return out;
}

function delayMs(auth, attempt, cfg, nowMs) {
  const min = cfg.minDelaySec * 1000, max = cfg.maxDelaySec * 1000;
  let delay = min * Math.pow(2, Math.min(Math.max(attempt, 0), 6));
  if (auth && Number.isFinite(auth.retryAt) && auth.retryAt > nowMs) delay = auth.retryAt - nowMs + cfg.marginSec * 1000;
  return Math.max(min, Math.min(max, Math.round(delay)));
}

// Segments of this chunk that are not rendered yet; null when that cannot be told. Only with 0 is a second
// run safe: nothing of the first run can still be dispatching a segment.
function openSegments(args) {
  const db = args && args.ctx && args.ctx.db;
  const id = args && args.row && args.row.id;
  if (!db || typeof db.prepare !== 'function' || !id) return null;
  const row = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'succeeded' THEN 0 ELSE 1 END) AS open FROM segments WHERE chunk_id = ?").get(id);
  if (!row || !(Number(row.total) > 0)) return null;
  return Number(row.open) || 0;
}

function freshRow(args) {
  try {
    const row = args.ctx.db.prepare('SELECT * FROM chunks WHERE id = ?').get(args.row.id);
    return row && row.id === args.row.id ? row : null;
  } catch { return null; }
}

function defaultSleep(ms) {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); if (timer && typeof timer.unref === 'function') timer.unref(); });
}

function wrapChunk(original, { sleep = defaultSleep, now = () => Date.now(), read = readConfig, patient = null,
  log = message => console.log(message), stats = null } = {}) {
  if (typeof original !== 'function') throw new TypeError('chunk worker must be a function');
  if (original.__vfChunkAuthRetry) return original;
  const st = stats || { waits: 0, recovered: 0, gaveUp: 0, openSegments: 0, waiting: 0, lastAt: null, lastJob: null, lastChunk: null };
  // Diagnostics (see DIAG above): added to a stats object of the first version as well.
  for (const key of ['calls', 'errors', 'unrecognised']) if (typeof st[key] !== 'number') st[key] = 0;
  if (!('lastUnrecognised' in st)) st.lastUnrecognised = null;
  const say = (args, level, message) => {
    try { if (args && args.ctx && typeof args.ctx.emit === 'function') args.ctx.emit({ level, step: 'chunkRender', chunkId: args.row && args.row.id, message }); } catch { /* an event must never break a render */ }
  };
  const wrapped = async function chunkWithAuthRetry(args) {
    let current = args, waitedMs = 0, attempt = 0;
    st.calls++;
    for (;;) {
      let error;
      try {
        const result = await original.call(this, current);
        if (attempt > 0) {
          st.recovered++;
          say(current, 'info', `Chunk ${current.row && current.row.idx}: render authorization is back after ${Math.round(waitedMs / 1000)} s; the chunk went on`);
        }
        return result;
      } catch (caught) { error = caught; }

      let auth = null;
      try { auth = current && current.avatarPlanning !== true ? findAuth(error) : null; } catch { auth = null; }
      if (!auth) {
        try {
          st.errors++;
          if (error && typeof error === 'object' && TEXT.test(String(error.message || ''))) {
            st.unrecognised++;
            st.lastUnrecognised = { at: new Date(now()).toISOString(), job: current && current.jobId ? String(current.jobId).slice(0, 8) : null,
              chunk: current && current.row && current.row.idx != null ? current.row.idx : null,
              avatarPlanning: !!(current && current.avatarPlanning === true), shape: shape(error) };
          }
        } catch { /* diagnostics must never break a render */ }
        throw error;
      }
      let cfg;
      try { cfg = read(); } catch { cfg = DEFAULTS; }
      if (!cfg.enabled || waitedMs >= cfg.maxWaitMinutes * 60000) {
        if (attempt > 0) st.gaveUp++;
        throw error;
      }
      let open = null;
      try { open = openSegments(current); } catch { open = null; }
      if (open !== 0) {
        st.openSegments++;
        throw error;
      }

      const delay = delayMs(auth, attempt, cfg, now());
      attempt++;
      st.waits++;
      st.lastAt = new Date(now()).toISOString();
      st.lastJob = current && current.jobId ? String(current.jobId).slice(0, 8) : null;
      st.lastChunk = current && current.row && current.row.idx != null ? current.row.idx : null;
      if (attempt === 1) {
        const text = `Chunk ${st.lastChunk}: render authorization is temporarily unavailable; its segments are done, waiting to finish the chunk (first check in ${Math.round(delay / 1000)} s, at most ${cfg.maxWaitMinutes} min)`;
        say(current, 'warn', text);
        try { log(`[vf-chunk-auth-retry] ${st.lastJob} ${text}`); } catch { /* logging must never break a render */ }
      }
      // The app's stall watchdog counts a registered patient wait as progress.
      let beat = null;
      try { beat = typeof patient === 'function' ? patient(current.jobId) : null; } catch { beat = null; }
      const checkAbort = () => { if (current.ctx && typeof current.ctx.checkAbort === 'function') current.ctx.checkAbort(); };
      st.waiting++;
      try {
        for (let left = delay; left > 0; left -= SLICE_MS) {
          checkAbort(); // throws when the video was stopped or paused meanwhile: that error goes up
          try { if (beat && typeof beat.heartbeat === 'function') beat.heartbeat(); } catch { /* ignore */ }
          await sleep(Math.min(SLICE_MS, left));
        }
        checkAbort();
      } finally {
        st.waiting--;
        try { if (beat && typeof beat.end === 'function') beat.end(); } catch { /* ignore */ }
      }
      waitedMs += delay;
      const row = freshRow(current);
      if (row) current = { ...current, row };
    }
  };
  wrapped.__vfChunkAuthRetry = true;
  wrapped.__vfOriginal = original;
  wrapped.stats = st;
  return wrapped;
}

module.exports = { VERSION, DIAG, FILE, DEFAULTS, readConfig, isStop, findAuth, shape, delayMs, openSegments, wrapChunk };
