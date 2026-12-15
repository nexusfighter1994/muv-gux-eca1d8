'use strict';
// remote-admit-v1.
// First installed hot on 2026-12-11 (owner: "Check die ram bremse ab schau das die zuteilung davor schon passiert?
// Is das moeglich?"). It lived only in the running process and was gone after the API restart of 12.12.; found
// missing on 2026-12-15 (owner: "Schau das unsere fixes einen neustart immer ueberleben ... schau auch welche fixes
// wir noch verloren haben"). Now a module the RAM gate loads itself, so it is there after every start.
//
// What it does: an animation render (render lane, key frameshift) reaches the Home routing only AFTER the server
// RAM gate has admitted it with its full server estimate (~2 GB). With many recent reservations the gate kept such
// renders out while the Home PC had a free animation slot. When the gate refuses one for RAM (app_budget or
// live_headroom), this lets it through as long as the Home PC has a free animation slot that was not handed out in
// the last `windowMs` and the server really has `minFreeMb` MemAvailable; the route then sends it to Home first.
// Everything else stays with the gate. Knob /data/runtime/vf-remote-admit.json {"enabled", "minFreeMb", "windowMs"}
// (read at most once a second). Counters globalThis.__vfRemoteAdmit.stats; off: .uninstall() or {"enabled": false}.
const fs = require('node:fs');

const VERSION = 'remote-admit-v1';
const KNOB = '/data/runtime/vf-remote-admit.json';
const DEFAULTS = Object.freeze({ enabled: true, minFreeMb: 6144, windowMs: 30000 });

function createConfigReader({ file = KNOB, read = p => fs.readFileSync(p, 'utf8'), now = Date.now, ttlMs = 1000 } = {}) {
  let at = -Infinity, value = { ...DEFAULTS };
  return () => {
    const t = now();
    if (t - at < ttlMs && t >= at) return value;
    at = t; value = { ...DEFAULTS };
    try {
      const raw = JSON.parse(read(file));
      if (raw && typeof raw === 'object') {
        if (raw.enabled === false) value.enabled = false;
        const free = Number(raw.minFreeMb); if (Number.isFinite(free) && free >= 1024 && free <= 65536) value.minFreeMb = free;
        const window = Number(raw.windowMs); if (Number.isFinite(window) && window >= 1000 && window <= 600000) value.windowMs = window;
      }
    } catch { /* no knob file or unreadable: defaults */ }
    return value;
  };
}

function memAvailableMb(read = () => fs.readFileSync('/proc/meminfo', 'utf8')) {
  try { const m = /MemAvailable:\s+(\d+)/.exec(read()); return m ? Number(m[1]) / 1024 : 0; } catch { return 0; }
}

// Free Home animation slots as the animation route counts them; 0 unless the Home PC was confirmed ready in the last 20 s.
function homeFreeSlots(G = globalThis, now = Date.now) {
  try {
    const route = G.__vfFrameshiftRoute, caps = G.__vfHomeCapabilities;
    if (!route || !caps || caps.ready !== true || now() - caps.checkedAt > 20000) return 0;
    const s = typeof route.stats === 'function' ? route.stats() : route.stats;
    const slots = Number(s && s.limits && s.limits.slots) || 0;
    return Math.max(0, slots - (Number(s && s.homeInFlight) || 0));
  } catch { return 0; }
}

function createRemoteAdmit({ config = createConfigReader(), available = memAvailableMb, now = Date.now,
  homeFree = () => homeFreeSlots(globalThis, now) } = {}) {
  const granted = [];
  const stats = { version: VERSION, since: new Date(now()).toISOString(), allowed: 0, refusedNoSlot: 0, refusedRam: 0, errors: 0, lastAt: null };
  function decide(request, result) {
    try {
      if (!result || result === true || result.allowed !== false) return result;
      if (!request || request.lane !== 'render' || request.key !== 'frameshift') return result;
      const reason = result.wait && result.wait.reasonKey;
      if (reason !== 'app_budget' && reason !== 'live_headroom') return result;
      const c = config();
      if (!c || c.enabled === false) return result;
      const t = now();
      while (granted.length && (t - granted[0] > c.windowMs || t < granted[0])) granted.shift();
      if (homeFree() - granted.length <= 0) { stats.refusedNoSlot++; return result; }
      if (!(available() >= c.minFreeMb)) { stats.refusedRam++; return result; }
      granted.push(t); stats.allowed++; stats.lastAt = new Date(t).toISOString();
      return { allowed: true };
    } catch { stats.errors++; return result; }
  }
  return { decide, stats, granted };
}

// Puts the pre-admit behind the RAM gate's own decision. gate: the function createRealHeadroomGate returns.
function attach(gate, { baseDecide = null, publishGlobal = true, ...deps } = {}) {
  if (typeof gate !== 'function' || typeof gate.setDecide !== 'function') throw new TypeError('remote-admit: gate.setDecide missing');
  if (gate.remoteAdmit && gate.remoteAdmit.installed) return gate.remoteAdmit;
  const base = typeof baseDecide === 'function' ? baseDecide : (typeof gate.getDecide === 'function' ? gate.getDecide() : null);
  if (typeof base !== 'function') throw new TypeError('remote-admit: the gate\'s own decide is not reachable');
  const remote = createRemoteAdmit(deps);
  const chained = function vfRemoteAdmitDecide(request, result) { return remote.decide(request, base(request, result)); };
  gate.setDecide(chained);
  const api = { version: VERSION, installed: true, stats: remote.stats, granted: remote.granted,
    uninstall() { api.installed = false; gate.setDecide(base); return 'uninstalled'; } };
  try { Object.defineProperty(gate, 'remoteAdmit', { value: api, configurable: true, writable: true }); } catch { /* frozen gate: global only */ }
  if (publishGlobal) globalThis.__vfRemoteAdmit = api;
  return api;
}

module.exports = { VERSION, KNOB, DEFAULTS, createConfigReader, memAvailableMb, homeFreeSlots, createRemoteAdmit, attach };
