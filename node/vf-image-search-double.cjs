'use strict';
// vf-custom:vf-image-search-double-v1 (2026-11-29)
// Doubles b_roll_image / composite_image candidate count requested from /api/search/images
// (stock bVn=7 x 3 queries = 21 candidates -> 14 x 3 queries = 42 candidates before AI still fallback).
// aufsetzen-search-api ImageSearchRequest natively accepts count in 1..100 (default 20), and AKa()
// early-stops immediately as soon as any candidate reaches rank >= 9.
//
// Live 5s JSON knob: /data/runtime/vf-image-search-double.json
//   {"enabled": true, "multiplier": 2, "maxCount": 20}
// 100% reversible via globalThis.__vfImageSearchDouble.uninstall().

const fs = require('node:fs');

const VERSION = 'vf-image-search-double-v1';
const KNOB = '/data/runtime/vf-image-search-double.json';
const DEFAULTS = Object.freeze({ enabled: true, multiplier: 2, maxCount: 20 });

function readKnob(file = KNOB) {
  const out = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (raw.enabled === false) out.enabled = false;
      const m = Number(raw.multiplier);
      if (Number.isFinite(m) && m >= 1 && m <= 5) out.multiplier = m;
      const maxC = Number(raw.maxCount);
      if (Number.isInteger(maxC) && maxC >= 1 && maxC <= 100) out.maxCount = maxC;
    }
  } catch { /* defaults */ }
  return out;
}

function getUrlString(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url;
  return '';
}

function isImageSearchPost(input, init) {
  const method = String(init?.method || (input && typeof input === 'object' ? input.method : '') || 'GET').toUpperCase();
  if (method !== 'POST') return false;
  const url = getUrlString(input);
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.pathname === '/api/search/images' || u.pathname === '/api/search/images/';
  } catch {
    return /\/api\/search\/images\/?(?:\?|$)/.test(url);
  }
}

function rewriteBodyCount(body, cfg) {
  if (typeof body !== 'string' || body.length < 2 || body.length > 32768) return null;
  if (!body.includes('"count"')) return null;
  let obj;
  try { obj = JSON.parse(body); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.query !== 'string' || !obj.query.trim()) return null;
  const cur = Number(obj.count);
  if (!Number.isInteger(cur) || cur < 1 || cur >= cfg.maxCount) return null;
  const next = Math.min(cfg.maxCount, Math.max(cur, Math.round(cur * cfg.multiplier)));
  if (next === cur) return null;
  obj.count = next;
  return { body: JSON.stringify(obj), from: cur, to: next };
}

function install({ target = globalThis, knobFile = KNOB, now = Date.now, publishGlobal = true } = {}) {
  if (publishGlobal && globalThis.__vfImageSearchDouble?.active) {
    return globalThis.__vfImageSearchDouble;
  }
  if (!target || typeof target.fetch !== 'function') {
    return null;
  }

  let active = true;
  let cfgAt = -Infinity;
  let cfg = { ...DEFAULTS };
  const getCfg = () => {
    const t = now();
    if (t - cfgAt >= 5000) {
      cfgAt = t;
      cfg = readKnob(knobFile);
    }
    return cfg;
  };

  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    doubled: 0,
    passThrough: 0,
    lastFrom: null,
    lastTo: null,
    lastAt: null,
  };

  const origFetch = target.fetch;

  function vfImageSearchDoubleFetch(input, init) {
    if (!active) return origFetch.call(this, input, init);
    try {
      if (isImageSearchPost(input, init) && init && typeof init.body === 'string') {
        const c = getCfg();
        if (c.enabled) {
          const rw = rewriteBodyCount(init.body, c);
          if (rw) {
            stats.doubled++;
            stats.lastFrom = rw.from;
            stats.lastTo = rw.to;
            stats.lastAt = new Date().toISOString();
            const nextInit = { ...init, body: rw.body };
            // Strip any stale Content-Length header if present
            if (nextInit.headers && typeof nextInit.headers === 'object' && !(nextInit.headers instanceof Headers) && !Array.isArray(nextInit.headers)) {
              let hasCL = false;
              for (const k of Object.keys(nextInit.headers)) {
                if (k.toLowerCase() === 'content-length') { hasCL = true; break; }
              }
              if (hasCL) {
                const h = {};
                for (const [k, v] of Object.entries(nextInit.headers)) {
                  if (k.toLowerCase() !== 'content-length') h[k] = v;
                }
                nextInit.headers = h;
              }
            }
            return origFetch.call(this, input, nextInit);
          }
        }
      }
    } catch {
      // Fail-closed: always pass original args untouched
    }
    stats.passThrough++;
    return origFetch.call(this, input, init);
  }

  target.fetch = vfImageSearchDoubleFetch;

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    if (target.fetch === vfImageSearchDoubleFetch) {
      target.fetch = origFetch;
    }
    if (publishGlobal && globalThis.__vfImageSearchDouble === api) {
      delete globalThis.__vfImageSearchDouble;
    }
    return true;
  }

  const api = { active: true, stats, uninstall };
  if (publishGlobal) globalThis.__vfImageSearchDouble = api;
  return api;
}

module.exports = { install, rewriteBodyCount, isImageSearchPost, VERSION, KNOB, DEFAULTS };
