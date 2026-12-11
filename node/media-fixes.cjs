'use strict';
// media-fixes-v1 (2026-12-10). Three owner requests from 10.12.2026, built in through media-fixes-install.py:
//  1. Fish Audio TTS ("anstatt bei fish audio zu failen wenn die meldung kommt waere ein wait nicht schlecht und retrie bis es
//     klappt"): transient errors (HTTP 500/502/503/504, "no datacenter", "drained", dropped connections, timeouts) wait
//     15 s, 30 s, 60 s, then every 120 s and send the same request again, for up to 6 h. 4xx still fails at once.
//  2. Openlux gpt-image-2.5 with native transparency ("Stell auch openlux auf gpt 2.5 um ... das sollte weniger
//     freistellarbeit machen"): Openlux gpt-image-2.5/2.6 routes join the native-alpha asset path, and an Openlux call that
//     asks for a transparent background gets background transparent + PNG (the stock call always sent opaque JPEG).
//  3. Primary matte model lucataco/remove-bg ("Lucataco schaut doch vielversprechend aus ... 10/14 is besser"); Bria stays
//     the fallback. Test 10.12. (14 real assets, the app's own matte checks): lucataco 10/14, 851-labs 8/14, Bria 12/14.
// Knob /data/runtime/vf-media-fixes.json {fishWait, openluxAlpha, mattePrimary} (missing file = all on); fishWait and
// openluxAlpha are read per call (max every 5 s), mattePrimary at start.
const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');

const VERSION = 'media-fixes-v1';
const KNOB = '/data/runtime/vf-media-fixes.json';
const DEFAULTS = Object.freeze({ fishWait: true, openluxAlpha: true, mattePrimary: 'lucataco/remove-bg' });
let knobCache = { at: -Infinity, value: DEFAULTS };
function readKnob(now = Date.now()) {
  if (now - knobCache.at < 5000) return knobCache.value;
  let value = DEFAULTS;
  try {
    const raw = JSON.parse(fs.readFileSync(KNOB, 'utf8'));
    value = {
      fishWait: raw.fishWait !== false,
      openluxAlpha: raw.openluxAlpha !== false,
      mattePrimary: typeof raw.mattePrimary === 'string' ? raw.mattePrimary.trim() : DEFAULTS.mattePrimary,
    };
  } catch {}
  knobCache = { at: now, value };
  return value;
}

// ---------------------------------------------------------------- 1. Fish Audio wait + retry
const FISH = { baseMs: 15000, maxMs: 120000, capMs: 6 * 3600 * 1000 };
const fishStats = { calls: 0, waits: 0, recovered: 0, gaveUp: 0, waitingNow: 0, lastError: null, lastWaitAt: null };
function isTransientFish(e) {
  const code = String(e?.code || ''), msg = String(e?.message || e || '');
  if (/^http_(500|502|503|504)$/.test(code)) return true;
  if (/^http_4\d\d$/.test(code)) return false;
  return /no datacenter|drained|service unavailable|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|UND_ERR|other side closed|timed out|timeout/i
    .test(code + ' ' + msg);
}
function fishDelay(attempt, cfg = FISH) { return Math.min(cfg.maxMs, cfg.baseMs * 2 ** attempt); }
function wrapFishTts(run, { log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), cfg = FISH, knob = readKnob, now = () => Date.now() } = {}) {
  if (typeof run !== 'function') throw new Error('Fish TTS runner missing');
  const wrapped = async function (apiKey, fn, opts) {
    fishStats.calls++;
    const t0 = now(); let attempt = 0, waited = false;
    for (;;) {
      try {
        const r = await run.call(this, apiKey, fn, opts);
        if (waited) fishStats.recovered++;
        return r;
      } catch (e) {
        if (!knob().fishWait || !isTransientFish(e) || now() - t0 > cfg.capMs) { if (waited) fishStats.gaveUp++; throw e; }
        const delay = fishDelay(attempt, cfg); attempt++; waited = true;
        fishStats.waits++;
        fishStats.lastError = (String(e?.code || '') + ' ' + String(e?.message || e)).slice(0, 200);
        fishStats.lastWaitAt = new Date(now()).toISOString();
        try { log({ provider: 'fishaudio', label: opts?.label, attempt, waitMs: delay, error: fishStats.lastError }, 'Fish Audio unavailable - waiting, then sending the same request again'); } catch {}
        fishStats.waitingNow++;
        try { await sleep(delay); } finally { fishStats.waitingNow--; }
      }
    }
  };
  wrapped.original = run;
  wrapped.__vfMediaFixes = VERSION;
  return wrapped;
}

// ---------------------------------------------------------------- 2. Openlux gpt-image-2.5 native alpha
const OPENLUX_NATIVE = /^gpt-image-2\.[56](?:-(?:flare|sunburst))?(?:-c)?$/i;
const OPENLUX_IMAGES = /^https:\/\/api\.openlux\.ai\/v1\/images\//;
const olStats = { qnOpenlux: 0, transparentCalls: 0, rewritten: 0, lastAt: null };
function openluxAlpha({ qn, render, http }, { knob = readKnob } = {}) {
  if (typeof qn !== 'function' || typeof render !== 'function' || typeof http !== 'function') throw new Error('Openlux image functions missing');
  const als = new AsyncLocalStorage();
  const wQn = function (route) {
    try {
      if (knob().openluxAlpha && route && route.provider === 'openlux' && OPENLUX_NATIVE.test(String(route.model || ''))) { olStats.qnOpenlux++; return route.model; }
    } catch {}
    return qn.apply(this, arguments);
  };
  const wRender = function (a) {
    if (knob().openluxAlpha && a && a.route && a.route.provider === 'openlux' && a.background === 'transparent') {
      olStats.transparentCalls++;
      return als.run({ transparent: true }, () => render.apply(this, arguments));
    }
    return render.apply(this, arguments);
  };
  const wHttp = function (url, g) {
    try {
      const st = als.getStore();
      if (st && st.transparent && OPENLUX_IMAGES.test(String(url)) && g) {
        if (g.json) {
          g.json = { ...g.json, background: 'transparent', output_format: 'png' };
          delete g.json.output_compression;
          olStats.rewritten++; olStats.lastAt = new Date().toISOString();
        } else if (g.form && typeof g.form.append === 'function') {
          g.form.append('background', 'transparent'); g.form.append('output_format', 'png');
          olStats.rewritten++; olStats.lastAt = new Date().toISOString();
        }
      }
    } catch {}
    return http.apply(this, arguments);
  };
  for (const [w, o] of [[wQn, qn], [wRender, render], [wHttp, http]]) { w.original = o; w.__vfMediaFixes = VERSION; }
  return { qn: wQn, render: wRender, http: wHttp, stats: olStats };
}

// ---------------------------------------------------------------- 3. primary matte model
const MATTE_INPUTS = Object.freeze({ 'lucataco/remove-bg': ['image'], 'men1scus/birefnet': ['image', 'resolution'] });
const matteStats = { model: null, reduced: 0 };
// Returns the model to use as the primary matte model (or null = keep stock) and wraps the Replicate client so the
// 851-labs style input the stock code builds for the primary model is reduced to the keys the new model accepts.
function mattePrimary(client, { knob = readKnob } = {}) {
  const model = knob().mattePrimary;
  if (!model || !MATTE_INPUTS[model] || !client || typeof client.runPrediction !== 'function') return null;
  const keys = MATTE_INPUTS[model];
  const run = client.runPrediction;
  if (!run.__vfMediaFixes) {
    const wrapped = function (m, input, ...rest) {
      if (m === model && input && typeof input === 'object') { matteStats.reduced++; input = Object.fromEntries(keys.filter(k => k in input).map(k => [k, input[k]])); }
      return run.call(this, m, input, ...rest);
    };
    wrapped.original = run; wrapped.__vfMediaFixes = VERSION;
    client.runPrediction = wrapped;
  }
  matteStats.model = model;
  return model;
}

module.exports = { VERSION, KNOB, DEFAULTS, readKnob, isTransientFish, fishDelay, wrapFishTts, fishStats, FISH,
  OPENLUX_NATIVE, openluxAlpha, olStats, mattePrimary, matteStats, MATTE_INPUTS };
