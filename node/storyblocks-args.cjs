'use strict';
// storyblocks-args-v1 (2026-12-17). The owner connected his Storyblocks account; the built-in connection test then got
// "Input validation error: Invalid arguments for tool search_videos: content_type: Must be a comma-separated list of:
// footage, motionbackgrounds, templates, all." The bundle (2026.12.08.13) fills the free-text field content_type of
// Storyblocks' MCP tool search_videos with its generic video word ("video"), so every Storyblocks search failed.
//
// Fix: a fetch wrapper for POST requests to https://mcp.storyblocks.com/ only. In a JSON-RPC "tools/call" of
// search_videos an invalid content_type becomes the knob value (default "footage" = stock footage clips). Everything
// else passes untouched; any parse problem passes the original request (fail-open). The bundle's MCP client posts
// through its HTTP helper, which calls globalThis.fetch at request time, so this works live and from boot.
// Knob /data/runtime/vf-storyblocks-args.json {"enabled": true, "contentType": "footage"} (read at most every 5 s).
// Stats: globalThis.__vfStoryblocksArgs.stats.
const fs = require('node:fs');

const VERSION = 'storyblocks-args-v1';
const KNOB = '/data/runtime/vf-storyblocks-args.json';
const DEFAULTS = Object.freeze({ enabled: true, contentType: 'footage' });
const HOST = /^https:\/\/mcp\.storyblocks\.com\//i;
const ALLOWED = new Set(['footage', 'motionbackgrounds', 'templates', 'all']);

function validContentType(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return value.split(',').every((part) => ALLOWED.has(part.trim().toLowerCase()));
}

// One JSON-RPC message; true when its content_type was replaced.
function fixMessage(msg, contentType) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'tools/call') return false;
  const params = msg.params;
  if (!params || typeof params !== 'object' || params.name !== 'search_videos') return false;
  const args = params.arguments;
  if (!args || typeof args !== 'object' || !Object.prototype.hasOwnProperty.call(args, 'content_type')) return false;
  if (validContentType(args.content_type)) return false;
  args.content_type = contentType;
  return true;
}

// Returns the rewritten body string, or null when nothing changes.
function rewriteBody(body, contentType = DEFAULTS.contentType) {
  let text = null;
  if (typeof body === 'string') text = body;
  else if (body instanceof Uint8Array) { try { text = Buffer.from(body).toString('utf8'); } catch { return null; } }
  if (text == null || text.length > 262144 || !text.includes('search_videos')) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  let changed = false;
  for (const msg of list) if (fixMessage(msg, contentType)) changed = true;
  return changed ? JSON.stringify(parsed) : null;
}

function makeKnob(file = KNOB, now = Date.now) {
  let cache = null;
  let at = 0;
  return function knob() {
    const t = now();
    if (cache && t - at < 5000) return cache;
    let value = { ...DEFAULTS };
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') value = { ...value, ...raw };
    } catch {}
    cache = value;
    at = t;
    return value;
  };
}

function urlOf(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input.href === 'string') return input.href;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

// The body length changes: drop a caller-set content-length so fetch computes it.
function withoutLength(headers) {
  if (!headers) return headers;
  try {
    if (typeof headers.forEach === 'function' && typeof headers.delete === 'function') {
      const copy = new Headers(headers);
      copy.delete('content-length');
      return copy;
    }
    if (Array.isArray(headers)) return headers.filter((pair) => String(pair?.[0] || '').toLowerCase() !== 'content-length');
    if (typeof headers === 'object') {
      const copy = { ...headers };
      for (const key of Object.keys(copy)) if (key.toLowerCase() === 'content-length') delete copy[key];
      return copy;
    }
  } catch {}
  return headers;
}

function install({ target = globalThis, knob = makeKnob(), publishGlobal = true } = {}) {
  const prev = target.__vfStoryblocksArgs;
  if (prev && prev.active && typeof prev.uninstall === 'function') prev.uninstall();
  const origFetch = target.fetch;
  if (typeof origFetch !== 'function') return null;
  const stats = { version: VERSION, active: true, since: new Date().toISOString(), storyblocksPosts: 0, rewritten: 0, errors: 0, lastRewrite: null };
  let active = true;

  async function vfStoryblocksArgsFetch(input, init) {
    try {
      if (active && init && init.body != null && HOST.test(urlOf(input)) && String(init.method || 'GET').toUpperCase() === 'POST') {
        stats.storyblocksPosts++;
        const k = knob();
        if (k.enabled !== false) {
          const contentType = validContentType(k.contentType) ? k.contentType : DEFAULTS.contentType;
          const body = rewriteBody(init.body, contentType);
          if (body) {
            stats.rewritten++;
            stats.lastRewrite = new Date().toISOString();
            return origFetch.call(this, input, { ...init, body, headers: withoutLength(init.headers) });
          }
        }
      }
    } catch {
      stats.errors++;
    }
    return origFetch.call(this, input, init);
  }

  target.fetch = vfStoryblocksArgsFetch;

  function uninstall() {
    if (!active) return false;
    active = false;
    stats.active = false;
    api.active = false;
    if (target.fetch === vfStoryblocksArgsFetch) target.fetch = origFetch;
    if (publishGlobal && target.__vfStoryblocksArgs === api) delete target.__vfStoryblocksArgs;
    return true;
  }

  const api = { version: VERSION, active: true, stats, uninstall };
  if (publishGlobal) target.__vfStoryblocksArgs = api;
  return api;
}

module.exports = { VERSION, KNOB, DEFAULTS, validContentType, fixMessage, rewriteBody, makeKnob, withoutLength, install };
