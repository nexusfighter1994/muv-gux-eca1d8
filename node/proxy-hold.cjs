'use strict';
// vf-custom:proxy-hold-v1 (2026-12-13)
// Owner: "sollte wirklich abfallen auf zb 10 healthy proxys dann muessen wir vidforge fuer 1h pausieren! auch wenn wir dadurch
// segmente verlieren!" - YouTube blocks proxies that are used too much. A host service (claude-watch/vf-proxy-guard.py)
// counts ClipVault's healthy proxies every minute and writes the hold into the knob file; this module then stops handing out
// slots of the two ClipVault lanes. Requests already running finish, everything waiting stays in its queue and goes on after
// the hold, so nothing is lost and no video has to be paused (a video pause takes 1+ h and lets the next videos start).
// Knob /data/runtime/vf-proxy-hold.json {"enabled": true, "since": ISO, "until": ISO, "reason": "..."}; missing, unreadable,
// enabled false or a hold longer than MAX_HOLD_MS = no hold.
const fs = require('node:fs');
const VERSION = 'proxy-hold-v1';
const KNOB = '/data/runtime/vf-proxy-hold.json';
const LANES = Object.freeze(['clipvault', 'clipvault_search']);
const MAX_HOLD_MS = 2 * 3600 * 1000;

function readHold(file = KNOB, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const since = Date.parse(raw.since), until = Date.parse(raw.until);
    if (raw.enabled === false || !Number.isFinite(since) || !Number.isFinite(until)) return null;
    if (since > now + 60000 || until <= now || until - since > MAX_HOLD_MS) return null;
    return { since, until, reason: String(raw.reason || '').slice(0, 160) };
  } catch { return null; }
}

// dispatch(lane) hands out free slots of one lane; purge(lane) drops waiters of cancelled videos; kick(lane) runs the dispatcher
function install({ getDispatch, setDispatch, purge = () => {}, kick, file = KNOB, now = Date.now, everyMs = 5000, log = () => {}, timers = true }) {
  const dispatch = getDispatch();
  if (typeof dispatch !== 'function' || typeof kick !== 'function') throw new TypeError('lane dispatcher missing');
  if (dispatch.__vfProxyHold) throw new Error('proxy hold already installed');
  const stats = { version: VERSION, installedAt: new Date(now()).toISOString(), holds: 0, blocked: 0, active: false, until: null, reason: null, lastEndedAt: null };
  let hold = null, checkedAt = -Infinity;
  const current = () => {
    const t = now();
    if (t - checkedAt >= everyMs || t < checkedAt) { checkedAt = t; hold = readHold(file, t); }
    return hold && hold.until > t ? hold : null;
  };
  async function vfProxyHoldDispatch(lane, ...rest) {
    if (LANES.includes(lane) && current()) {
      stats.blocked++;
      try { purge(lane); } catch { /* the next normal run does it */ }
      return undefined;
    }
    return dispatch.call(this, lane, ...rest);
  }
  Object.defineProperty(vfProxyHoldDispatch, '__vfProxyHold', { value: VERSION });
  Object.defineProperty(vfProxyHoldDispatch, 'original', { value: dispatch });
  setDispatch(vfProxyHoldDispatch);
  function tick() {
    const h = current(), was = stats.active;
    stats.active = !!h; stats.until = h ? new Date(h.until).toISOString() : null; stats.reason = h ? h.reason : null;
    if (h && !was) { stats.holds++; log(`ClipVault lanes on hold until ${stats.until} (${h.reason})`); }
    if (!h && was) {
      stats.lastEndedAt = new Date(now()).toISOString(); log('ClipVault hold over, lanes go on');
      for (const lane of LANES) Promise.resolve().then(() => kick(lane)).catch(() => {});
    }
  }
  const timer = timers ? setInterval(tick, everyMs) : null;
  timer?.unref?.();
  function uninstall() {
    if (timer) clearInterval(timer);
    if (getDispatch() === vfProxyHoldDispatch) setDispatch(dispatch);
    for (const lane of LANES) Promise.resolve().then(() => kick(lane)).catch(() => {});
    return 'uninstalled';
  }
  return { version: VERSION, stats, tick, current, uninstall };
}

module.exports = { VERSION, KNOB, LANES, MAX_HOLD_MS, readHold, install };
