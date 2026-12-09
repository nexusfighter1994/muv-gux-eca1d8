'use strict';
// Cost summary throttle (2026-11-30).
//
// What happened: the app keeps a cost summary per video (pipeline_jobs.cost_actual_json). recordUsage rebuilds
// it after EVERY usage row, and a rebuild reads all usage rows and all provider attempts of the video again.
// For a video with a long history that is expensive: db3aa71f (10,944 usage rows, 250,346 provider attempts)
// needed 0.7 s per usage row. When it started again at 11:34Z it wrote 60-95 usage rows per minute, and the
// API main thread did little else for ten minutes: health checks timed out, docker reported unhealthy,
// dispatching stopped and the server load fell from about 75 to 12.
//
// What this does: the summary of one video is rebuilt at most once per window (15 s). The first call in a
// window runs at once. Further calls in the window only mark the video, and one rebuild follows when the
// window ends, so the stored summary is never older than one window and always catches the last usage row.
// The step that runs when a video has finished (it reads the summary for the cost profile) is wrapped too:
// while it runs, its own call goes straight to the app's function, so it always gets a fresh summary.
// Any error in the bookkeeping here falls back to the app's own function.
// Hot knob: /data/runtime/vf-cost-summary.json   {"enabled": true, "windowSec": 15}
const fs = require('node:fs');

const VERSION = 1;
const FILE = '/data/runtime/vf-cost-summary.json';
const DEFAULTS = Object.freeze({ enabled: true, windowSec: 15 });
const CONFIG_TTL_MS = 5000;
const IDLE_MS = 30 * 60 * 1000;
const PRUNE_EVERY = 500;

function readConfig(file = FILE, readFile = fs.readFileSync) {
  let raw = {};
  try { raw = JSON.parse(readFile(file, 'utf8')) || {}; } catch { raw = {}; }
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) };
  const seconds = Number(cfg.windowSec);
  cfg.windowSec = Number.isFinite(seconds) && seconds >= 1 ? Math.min(seconds, 300) : DEFAULTS.windowSec;
  cfg.enabled = cfg.enabled !== false;
  return cfg;
}

// The knob file is read at most every few seconds, not on every usage row.
function cachedConfig(now = Date.now, read = readConfig) {
  let at = -Infinity; let cfg = DEFAULTS;
  return () => { const t = now(); if (t - at >= CONFIG_TTL_MS) { at = t; cfg = read(); } return cfg; };
}

function create(original, deps = {}) {
  if (typeof original !== 'function') throw new TypeError('cost summary function expected');
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || ((fn, ms) => { const timer = setTimeout(fn, ms); if (timer && typeof timer.unref === 'function') timer.unref(); return timer; });
  const read = deps.read || cachedConfig(now);
  const jobs = new Map(); // job id -> { last, value, has, timer, dirty }
  const st = { version: VERSION, ran: 0, skipped: 0, trailing: 0, fresh: 0, direct: 0, errors: 0, jobs: 0 };
  let fresh = 0; let calls = 0;

  function rebuild(key, entry, counter) {
    entry.last = now(); entry.dirty = false; entry.has = false;
    const value = original(key);
    entry.value = value; entry.has = true; st[counter] += 1;
    return value;
  }

  function prune() {
    const t = now();
    for (const [key, entry] of jobs) if (!entry.timer && !entry.dirty && t - entry.last > IDLE_MS) jobs.delete(key);
    st.jobs = jobs.size;
  }

  function summary(id) {
    if (id == null) return original(id);
    const key = String(id);
    // The finishing step asked: straight through, and what it computed is the newest summary we know.
    if (fresh > 0) {
      const value = original(key);
      st.fresh += 1;
      try { const entry = jobs.get(key); if (entry) { entry.value = value; entry.has = true; entry.last = now(); entry.dirty = false; } } catch { st.errors += 1; }
      return value;
    }
    let entry = null;
    try {
      const cfg = read();
      if (!cfg || cfg.enabled === false) { st.direct += 1; entry = null; } else {
        entry = jobs.get(key);
        if (!entry) { entry = { last: -Infinity, value: undefined, has: false, timer: null, dirty: false }; jobs.set(key, entry); st.jobs = jobs.size; }
        if ((calls += 1) % PRUNE_EVERY === 0) prune();
        const windowMs = cfg.windowSec * 1000;
        const waited = now() - entry.last;
        if (entry.has && waited < windowMs) {
          entry.dirty = true; st.skipped += 1;
          if (!entry.timer) {
            const held = entry;
            held.timer = setTimer(() => {
              held.timer = null;
              if (!held.dirty) return;
              try { rebuild(key, held, 'trailing'); } catch { st.errors += 1; }
            }, Math.max(0, windowMs - waited));
          }
          return entry.value;
        }
      }
    } catch { st.errors += 1; return original(key); }
    // Outside the try on purpose: an error of the app's own function reaches the caller as it always did.
    return entry ? rebuild(key, entry, 'ran') : original(key);
  }
  summary.__vfCostThrottle = true;
  summary.__vfOriginal = original;

  // Wraps a SYNCHRONOUS function whose own summary call must not be answered from the window.
  function finishing(fn) {
    if (typeof fn !== 'function') throw new TypeError('finishing step function expected');
    if (fn.__vfCostFinishing) return fn;
    const wrapped = function (...args) { fresh += 1; try { return fn.apply(this, args); } finally { fresh -= 1; } };
    wrapped.__vfCostFinishing = true;
    wrapped.__vfOriginal = fn;
    return wrapped;
  }

  return { summary, finishing, stats: st, pending: () => [...jobs.values()].filter(entry => entry.timer).length, size: () => jobs.size, prune };
}

module.exports = { VERSION, FILE, DEFAULTS, CONFIG_TTL_MS, IDLE_MS, readConfig, cachedConfig, create };
