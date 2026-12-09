'use strict';
// Steps-JSON parse memo (2026-12-02, owner: "die api soll sogut wie immer sauber sein").
//
// Every progress update of a video (the app's ud() -> O_e() -> progress builder, several times per chunk while a
// video plans its chunks, every 5 s from job priority) read pipeline_jobs.steps_json (390-955 KB: the stored
// results of intake/script/chunking/tts/visualPlan) and ran JSON.parse on it, only to read each step's `status`.
// 02.12. 18:09Z CPU profile: 36 % of the API main thread in that parse plus 21 % garbage collection, while three
// videos planned 89-101 chunks each; the HTTP accept queue stood at 512/511 for 30+ min (site unreachable).
//
// The wrapped parser is used ONLY by the progress builder, which reads `steps[name]?.status` and checks
// `steps[name] != null`. So it returns a slim object {name: {status}} (non-objects kept as they are) and caches
// it per distinct steps_json text (key = length, then full string equality). steps_json does not change while a
// video renders chunks, so nearly every call is a hit and allocates nothing.
// Kill switch without a restart: /data/runtime/vf-steps-memo.json {"enabled": false} (read at most every 30 s)
// or globalThis.__vfStepsMemo.state.enabled = false.

const fs = require('node:fs');

const VERSION = 'steps-parse-memo-v1';
const KNOB = process.env.VF_STEPS_MEMO_FILE || '/data/runtime/vf-steps-memo.json';
const DEFAULTS = Object.freeze({ enabled: true, minLength: 4096, maxEntries: 48, knobEveryMs: 30000 });

function slimSteps(full) {
  const out = {};
  for (const key of Object.keys(full)) {
    const v = full[key];
    out[key] = v !== null && typeof v === 'object' ? { status: v.status } : v;
  }
  return out;
}

function wrapStepsParse(original, opts = {}) {
  if (typeof original !== 'function') throw new TypeError('wrapStepsParse: original must be a function');
  if (original.__vfStepsMemo) return original;
  const cfg = { ...DEFAULTS, ...opts };
  const readFile = opts.readFile || (p => fs.readFileSync(p, 'utf8'));
  const now = opts.now || Date.now;
  const cache = new Map(); // text length -> { s, v, at }
  const state = { enabled: cfg.enabled, knobAt: -Infinity, knobError: null };
  const stats = { calls: 0, hits: 0, parses: 0, bypass: 0, evictions: 0, mismatches: 0, since: new Date(now()).toISOString() };
  let tick = 0;

  function readKnob() {
    const t = now();
    if (t - state.knobAt < cfg.knobEveryMs) return;
    state.knobAt = t;
    try {
      const k = JSON.parse(readFile(KNOB));
      if (k && typeof k.enabled === 'boolean') state.enabled = k.enabled;
      state.knobError = null;
    } catch (e) {
      state.knobError = e && e.code === 'ENOENT' ? null : String(e && e.message || e);
    }
  }

  function wrapped(text, fallback = {}) {
    stats.calls++;
    readKnob();
    if (!state.enabled || typeof text !== 'string' || text.length < cfg.minLength) {
      stats.bypass++;
      return original(text, fallback);
    }
    const hit = cache.get(text.length);
    if (hit) {
      if (hit.s === text) { stats.hits++; hit.at = ++tick; return hit.v; }
      stats.mismatches++;
    }
    stats.parses++;
    const full = original(text, fallback);
    if (full === fallback || full === null || typeof full !== 'object' || Array.isArray(full)) return full;
    const v = slimSteps(full);
    if (!hit && cache.size >= cfg.maxEntries) {
      let oldKey = null, oldAt = Infinity;
      for (const [k, x] of cache) if (x.at < oldAt) { oldAt = x.at; oldKey = k; }
      if (oldKey !== null) { cache.delete(oldKey); stats.evictions++; }
    }
    cache.set(text.length, { s: text, v, at: ++tick });
    return v;
  }

  wrapped.__vfStepsMemo = true;
  wrapped.__vfOrig = original;
  wrapped.stats = stats;
  wrapped.state = state;
  wrapped.size = () => cache.size;
  wrapped.clear = () => cache.clear();
  return wrapped;
}

module.exports = { wrapStepsParse, slimSteps, VERSION, DEFAULTS };
