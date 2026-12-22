'use strict';
// vf-custom:openai-images-only-v1 (2026-12-17, owner: "openai api will ich NUR für bilder nutzen! schau das sonst keine
// calls druchgehen! ... mach das da raus NUR BILDER!").
// Wraps globalThis.fetch in the API process (every provider call goes through it: request helper -> uy() -> jR() ->
// globalThis.fetch, looked up per call). A request to api.openai.com that is not /v1/images/* (generations, edits) or a
// GET of /v1/models*, and every request to chatgpt.com (ChatGPT-account text route), is answered locally with HTTP 403
// and never leaves the server; the provider chain then moves on to its next leg. Image calls pass unchanged.
// Off without restart: /data/runtime/vf-openai-images-only.json {"enabled": false}. At boot: custom.mjs (VF_OPENAI_IMAGES_ONLY=0 skips).
const fs = require('node:fs');

const VERSION = 'openai-images-only-v1';
const KNOB = '/data/runtime/vf-openai-images-only.json';

function enabled(read = file => fs.readFileSync(file, 'utf8')) {
  try { return JSON.parse(read(KNOB))?.enabled !== false; } catch { return true; }
}

function urlOf(input) {
  try { return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url); } catch { return null; }
}

function allowed(url, method = 'GET') {
  const host = url.hostname.toLowerCase();
  if (host === 'api.openai.com') {
    if (url.pathname.startsWith('/v1/images/')) return true;
    if (url.pathname === '/v1/models' || url.pathname.startsWith('/v1/models/')) return String(method).toUpperCase() === 'GET';
    return false;
  }
  if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return false;
  return true;
}

function guardedHost(url) {
  const host = url.hostname.toLowerCase();
  return host === 'api.openai.com' || host === 'chatgpt.com' || host.endsWith('.chatgpt.com');
}

function blocked(url) {
  const body = JSON.stringify({ error: { message: 'Blocked by vf-custom openai-images-only: the OpenAI API is used for images only (' + url.hostname + url.pathname + ')',
    type: 'vf_openai_images_only', code: 'vf_openai_images_only' } });
  return new Response(body, { status: 403, headers: { 'content-type': 'application/json' } });
}

function wrap(fetchImpl, stats, isOn = enabled) {
  if (typeof fetchImpl !== 'function' || fetchImpl.__vfOpenAIImagesOnly) return fetchImpl;
  const guarded = function (input, init) {
    const url = urlOf(input);
    // 2026-12-20: read the knob file only for OpenAI/ChatGPT hosts (it was a readFileSync on EVERY provider call,
    // ~1 % of the API main thread); every other host is allowed anyway, so the result is the same.
    if (url && guardedHost(url) && isOn()) {
      const method = init?.method || (input && typeof input === 'object' && !(input instanceof URL) ? input.method : null) || 'GET';
      if (!allowed(url, method)) {
        stats.blocked += 1;
        stats.last = { at: new Date().toISOString(), host: url.hostname, path: url.pathname, method: String(method).toUpperCase() };
        return Promise.resolve(blocked(url));
      }
      if (url.hostname.toLowerCase() === 'api.openai.com') stats.passed += 1;
    }
    return fetchImpl.apply(this, arguments);
  };
  guarded.__vfOpenAIImagesOnly = VERSION;
  guarded.original = fetchImpl;
  return guarded;
}

function install(g = globalThis) {
  if (g.fetch?.__vfOpenAIImagesOnly && g.__vfOpenAIImagesOnly) return g.__vfOpenAIImagesOnly;
  const stats = { blocked: 0, passed: 0, last: null, since: new Date().toISOString() };
  g.fetch = wrap(g.fetch, stats);
  g.__vfOpenAIImagesOnly = {
    version: VERSION, stats,
    uninstall() { if (g.fetch?.__vfOpenAIImagesOnly && g.fetch.original) g.fetch = g.fetch.original; delete g.__vfOpenAIImagesOnly; },
  };
  return g.__vfOpenAIImagesOnly;
}

module.exports = { VERSION, KNOB, enabled, allowed, guardedHost, wrap, install };
