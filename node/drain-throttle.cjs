'use strict';
// Drain throttle (2026-12-02, owner: "ich komm nicht mehr auf die vf webseite").
// The scheduler drains a lane (sort all waiters, abort scan, admission loop) after every finished operation.
// With ~3,850 ffmpeg waiters that was ~4.3 drains/s x 43 ms = 19 % of the API main thread (19:23Z probe).
// For lanes with >= minWaiters waiters a drain runs at most once per minGapMs; a skipped drain schedules one
// redrain(lane) at the end of the gap, so nothing waits longer than minGapMs. Small lanes are untouched.
// Knob: /data/runtime/vf-drain-throttle.json {"enabled", "minGapMs", "minWaiters"} (read every 30 s).
const fs = require('fs');

const VERSION = 'drain-throttle-v1';
const KNOB = process.env.VF_DRAIN_THROTTLE_FILE || '/data/runtime/vf-drain-throttle.json';
const DEFAULTS = Object.freeze({ enabled: true, minGapMs: 1000, minWaiters: 1000, knobEveryMs: 30000 });

function wrapDrain(original, opts = {}) {
  if (typeof original !== 'function' || original.__vfDrainThrottle) return original;
  const waitersOf = typeof opts.waiters === 'function' ? opts.waiters : () => 0;
  const redrain = typeof opts.redrain === 'function' ? opts.redrain : null;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const knobFile = opts.knobFile === undefined ? KNOB : opts.knobFile;
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const stats = { calls: 0, small: 0, runs: 0, skipped: 0, timerRuns: 0, errors: 0, since: new Date().toISOString() };
  const state = { knobAt: -Infinity, knobError: null };
  const lanes = new Map();

  function readKnob() {
    if (!knobFile) return;
    const t = now();
    if (t - state.knobAt < cfg.knobEveryMs) return;
    state.knobAt = t;
    try {
      const k = JSON.parse(fs.readFileSync(knobFile, 'utf8'));
      if (typeof k.enabled === 'boolean') cfg.enabled = k.enabled;
      if (Number.isFinite(k.minGapMs) && k.minGapMs >= 0 && k.minGapMs <= 10000) cfg.minGapMs = k.minGapMs;
      if (Number.isFinite(k.minWaiters) && k.minWaiters >= 1) cfg.minWaiters = k.minWaiters;
      state.knobError = null;
    } catch (e) {
      if (e && e.code !== 'ENOENT') state.knobError = String(e && e.message || e);
    }
  }

  function wrapped(lane) {
    stats.calls++;
    readKnob();
    let n = 0;
    try { n = waitersOf(lane) || 0; } catch { stats.errors++; }
    if (!cfg.enabled || !redrain || n < cfg.minWaiters) { stats.small++; return original.apply(this, arguments); }
    let st = lanes.get(lane);
    if (!st) lanes.set(lane, st = { last: -Infinity, timer: null });
    const t = now();
    const wait = st.last + cfg.minGapMs - t;
    if (wait <= 0) { st.last = t; stats.runs++; return original.apply(this, arguments); }
    stats.skipped++;
    if (!st.timer) {
      st.timer = setTimeout(() => {
        st.timer = null; stats.timerRuns++;
        try { Promise.resolve(redrain(lane)).catch(() => { stats.errors++; }); } catch { stats.errors++; }
      }, wait + 5);
      if (typeof st.timer.unref === 'function') st.timer.unref();
    }
    return Promise.resolve();
  }
  wrapped.__vfDrainThrottle = true;
  wrapped.__vfOrig = original;
  wrapped.cfg = cfg;
  wrapped.stats = stats;
  wrapped.state = state;
  wrapped.lanes = () => Object.fromEntries([...lanes].map(([k, v]) => [k, { last: v.last, timer: !!v.timer }]));
  return wrapped;
}

module.exports = { wrapDrain, VERSION, DEFAULTS };
