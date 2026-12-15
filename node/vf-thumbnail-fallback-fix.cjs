'use strict';
// vf-custom:vf-thumbnail-fallback-fix-v1 (2026-11-29)
// Fixes two issues in the video pipeline thumbnail stage (ZERO core index.mjs edits, 100% reversible):
//
// 1. Missing configured fallback routes in video pipeline thumbnails (MYn -> UGt / Res / $es):
//    - In upstream 2026.11.27.14, openai-images-install.py wrapped WFa (Thumbnail Studio) instead
//      of MYn (video pipeline thumbnails), while thumbnail-openlux.mjs stepped aside whenever
//      globalThis.__vfOpenAIImages.enabled() was true.
//    - As a result, MYn() only returned [cliProxy, kieai-nb2, kieai-nbpro] and dropped configured
//      openaiImages + openlux (and #2/#3 retry legs from routingOrder.thumbnails).
//    - Meanwhile, WFa() already read UC('thumbnails', Dd()), so wrapping WFa() with BS() cloned
//      openlux#2 / openlux#3 a second time.
//    - Fix: wrap MYn() to inject enabled & configured openaiImages / openlux routes, strip any
//      pre-existing #N clones before calling BS('thumbnails', ...) so each configured leg appears
//      once in exact routingOrder.thumbnails order with per-id model resolution, and deduplicate
//      WFa() while honoring modEnabled('openaiImages') / modEnabled('thumbnailOpenlux').
//
// 2. Non-fatal skipped thumbnail variant logged as red level="error" in Oes():
//    - When UGt() exhausts all routes for a variant (or after SFW retry) without pauseRun, Oes()
//      skips the variant gracefully (returns null; video continues) but emitted level="error".
//    - Fix: wrap Oes()'s emit callback to downgrade ONLY those two exact non-fatal variant-skip
//      messages on step="thumbnails" from level="error" to level="warn". Real fatal/pauseRun errors
//      and unexpected exceptions remain untouched.
//
// v2 (2026-12-13, owner: "Bau es ein wir nutzen dort auch 2.5", "openlux auch 16:9"): the hot-only v1 was lost with the
// update of 2026-12-08, so every thumbnail that cli-proxy could not make went straight to Kie Nano Banana (0.02-0.03 $
// instead of 0.0025 $). Now part of the build (vf-thumbnail-fallback-fix-install.py). New:
//   - the OpenAI direct route stays out of the pipeline chain unless the knob openaiImages is true (its price is far higher);
//   - Openlux thumbnails made from a reference image ask for 1536x864 instead of 1536x1024 (stock), so nothing has to be
//     cropped away; a size rejection is sent once more with the stock size.
//
// Live 5s JSON knob: /data/runtime/vf-thumbnail-fallback-fix.json
//   {"enabled": true, "injectFallbackRoutes": true, "downgradeSkipErrorToWarn": true, "openaiImages": false, "native16x9": true}
// 100% reversible via globalThis.__vfThumbnailFallbackFix.uninstall().

const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');

const VERSION = 'vf-thumbnail-fallback-fix-v2';
const KNOB = '/data/runtime/vf-thumbnail-fallback-fix.json';
const DEFAULTS = Object.freeze({
  enabled: true,
  injectFallbackRoutes: true,
  downgradeSkipErrorToWarn: true,
  openaiImages: false,
  native16x9: true,
});

const OPENAI_ID = 'openaiImages';
const OPENAI_MODEL = 'gpt-image-2';
const OPENLUX_ID = 'openlux';
const OPENLUX_DEFAULT_MODEL = 'gpt-image-2.5-flare';
const OPENLUX_EDITS = /^https:\/\/api\.openlux\.ai\/v1\/images\/edits\b/;
const SIZE_16X9 = '1536x864';

const INSTANCE_RE = /^(.+)#([2-9]|1\d|20)$/;
const NON_FATAL_SKIP_RE = /^Thumbnail variant [^:]+: (?:every route failed [\u2014\u2013-] skipping without rewriting|generation failed again after SFW rewrite [\u2014\u2013-] skipping this variant)\b/;

function readKnob(file = KNOB) {
  const out = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const name of Object.keys(DEFAULTS)) if (typeof raw[name] === 'boolean') out[name] = raw[name];
    }
  } catch {
    // Missing or unreadable knob falls back to defaults.
  }
  return out;
}

function baseRouteId(id) {
  if (typeof id !== 'string') return '';
  const m = INSTANCE_RE.exec(id);
  return m ? m[1] : id;
}

function isInstanceRouteId(id) {
  return typeof id === 'string' && INSTANCE_RE.test(id);
}

function dedupeById(rows) {
  if (!Array.isArray(rows)) return rows;
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = row && typeof row.id === 'string' ? row.id : null;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(row);
  }
  return out;
}

function isNonFatalThumbnailSkipMessage(message) {
  return typeof message === 'string' && NON_FATAL_SKIP_RE.test(message);
}

function createConfigReader(knobFile = KNOB, now = Date.now) {
  let lastAt = -Infinity;
  let cached = { ...DEFAULTS };
  return () => {
    const t = now();
    if (t - lastAt >= 5000) {
      lastAt = t;
      cached = readKnob(knobFile);
    }
    return cached;
  };
}

function makeStats() {
  return {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    routesResolved: 0,
    routesInjected: 0,
    wfaResolved: 0,
    wfaDeduped: 0,
    errorDowngraded: 0,
    passThroughEmit: 0,
    native16x9: 0,
    sizeRefused: 0,
    openluxImages: 0,
    openluxFailed: 0,
    lastOpenluxAt: null,
    lastOpenluxError: null,
    lastRoutes: [],
    lastWfaRoutes: [],
    lastDowngradedAt: null,
    lastDowngradedMessage: null,
  };
}

function wrapPipelineThumbnailRoutes(origMYn, deps = {}, opts = {}) {
  if (typeof origMYn !== 'function') {
    throw new TypeError('wrapPipelineThumbnailRoutes requires origMYn function');
  }
  const isActive = opts.isActive || (() => true);
  const getCfg = opts.getCfg || createConfigReader(opts.knobFile, opts.now);
  const stats = opts.stats || makeStats();

  function vfThumbnailPipelineRoutes(options) {
    const origRows = origMYn.call(this, options);
    if (!isActive() || !Array.isArray(origRows)) return origRows;

    const cfg = getCfg();
    if (!cfg.enabled || !cfg.injectFallbackRoutes) return origRows;

    stats.routesResolved++;
    const oiEnabled = typeof deps.enabled === 'function' ? Boolean(deps.enabled()) : true;
    if (!oiEnabled) {
      const clean = dedupeById(origRows);
      stats.lastRoutes = clean.map(r => `${r.id}:${r.provider}/${r.model}`);
      return clean;
    }

    const extra = [];
    const oiCred = cfg.openaiImages && typeof deps.getCredential === 'function' ? deps.getCredential(OPENAI_ID, 'thumbnails') : null;
    if (oiCred?.apiKey) {
      extra.push({
        id: OPENAI_ID,
        provider: OPENAI_ID,
        model: OPENAI_MODEL,
        credential: oiCred,
      });
    }

    const olEnabled = typeof deps.openluxEnabled === 'function' ? Boolean(deps.openluxEnabled()) : true;
    if (olEnabled) {
      const olCred = typeof deps.getCredential === 'function' ? deps.getCredential(OPENLUX_ID, 'thumbnails') : null;
      if (olCred?.apiKey) {
        const olModel = (typeof deps.readModel === 'function' && deps.readModel('thumbnails', OPENLUX_ID)) || OPENLUX_DEFAULT_MODEL;
        extra.push({
          id: OPENLUX_ID,
          provider: OPENLUX_ID,
          model: olModel,
          credential: olCred,
        });
      }
    }

    if (extra.length === 0) {
      const clean = dedupeById(origRows);
      stats.lastRoutes = clean.map(r => `${r.id}:${r.provider}/${r.model}`);
      return clean;
    }

    const extraIds = new Set(extra.map(item => item.id));
    const repAvail = options && Object.prototype.hasOwnProperty.call(options, 'replicateAvailable')
      ? Boolean(options.replicateAvailable)
      : Boolean(typeof deps.getCredential === 'function' && deps.getCredential('replicate', 'thumbnails')?.apiKey);

    // Strip pre-existing #N clones (order/BS re-clones them cleanly once) and any colliding base IDs.
    // Also strip stock MYn's unconfigured replicate fallback placeholders when real routes exist.
    const baseRows = [];
    const seenBase = new Set();
    for (const row of origRows) {
      if (!row || typeof row !== 'object') continue;
      if (isInstanceRouteId(row.id)) continue;
      if (extraIds.has(row.id)) continue;
      if (!repAvail && row.provider === 'replicate') continue;
      if (row.id && seenBase.has(row.id)) continue;
      if (row.id) seenBase.add(row.id);
      baseRows.push(row);
    }

    const combined = [...baseRows, ...extra];
    const ordered = typeof deps.order === 'function' ? deps.order('thumbnails', combined) : combined;

    const resolved = dedupeById(ordered).map(row => {
      if (!row || typeof row !== 'object') return row;
      if (row.provider === OPENAI_ID) {
        return row.model === OPENAI_MODEL ? row : { ...row, model: OPENAI_MODEL };
      }
      if (typeof deps.readModel === 'function' && row.id) {
        const configuredModel = deps.readModel('thumbnails', row.id);
        if (configuredModel && configuredModel !== row.model) {
          return { ...row, model: configuredModel };
        }
      }
      return row;
    });

    stats.routesInjected++;
    stats.lastRoutes = resolved.map(r => `${r.id}:${r.provider}/${r.model}`);
    return resolved;
  }

  Object.defineProperty(vfThumbnailPipelineRoutes, '__vfThumbnailFallbackFix', { value: VERSION });
  return vfThumbnailPipelineRoutes;
}

function wrapStudioThumbnailRoutes(origWFa, deps = {}, opts = {}) {
  if (typeof origWFa !== 'function') {
    throw new TypeError('wrapStudioThumbnailRoutes requires origWFa function');
  }
  const isActive = opts.isActive || (() => true);
  const getCfg = opts.getCfg || createConfigReader(opts.knobFile, opts.now);
  const stats = opts.stats || makeStats();

  function vfThumbnailStudioRoutes(options) {
    const origRows = origWFa.call(this, options);
    if (!isActive() || !Array.isArray(origRows)) return origRows;

    const cfg = getCfg();
    if (!cfg.enabled || !cfg.injectFallbackRoutes) return origRows;

    stats.wfaResolved++;
    const oiEnabled = typeof deps.enabled === 'function' ? Boolean(deps.enabled()) : true;
    const olEnabled = typeof deps.openluxEnabled === 'function' ? Boolean(deps.openluxEnabled()) : true;

    const filtered = origRows.filter(row => {
      if (!row || typeof row !== 'object') return false;
      const base = baseRouteId(row.id);
      if ((row.provider === OPENAI_ID || base === OPENAI_ID) && !oiEnabled) return false;
      if ((row.provider === OPENLUX_ID || base === OPENLUX_ID) && !olEnabled) return false;
      return true;
    });

    const deduped = dedupeById(filtered);
    if (deduped.length < filtered.length) {
      stats.wfaDeduped += filtered.length - deduped.length;
    }
    stats.lastWfaRoutes = deduped.map(r => `${r.id}:${r.provider}/${r.model}`);
    return deduped;
  }

  Object.defineProperty(vfThumbnailStudioRoutes, '__vfThumbnailFallbackFix', { value: VERSION });
  return vfThumbnailStudioRoutes;
}

function wrapThumbnailEmit(emit, opts = {}) {
  if (typeof emit !== 'function') return emit;
  if (emit.__vfThumbnailWarnEmit) return emit;

  const isActive = opts.isActive || (() => true);
  const getCfg = opts.getCfg || createConfigReader(opts.knobFile, opts.now);
  const stats = opts.stats || makeStats();
  const now = opts.now || Date.now;

  function vfThumbnailWarnEmit(ev, ...rest) {
    if (
      isActive() &&
      ev &&
      typeof ev === 'object' &&
      ev.level === 'error' &&
      ev.step === 'thumbnails' &&
      isNonFatalThumbnailSkipMessage(ev.message)
    ) {
      const cfg = getCfg();
      if (cfg.enabled && cfg.downgradeSkipErrorToWarn) {
        stats.errorDowngraded++;
        stats.lastDowngradedAt = new Date(now()).toISOString();
        stats.lastDowngradedMessage = String(ev.message).slice(0, 240);
        return emit.call(this, { ...ev, level: 'warn' }, ...rest);
      }
    }
    stats.passThroughEmit++;
    return emit.call(this, ev, ...rest);
  }

  Object.defineProperty(vfThumbnailWarnEmit, '__vfThumbnailWarnEmit', { value: true });
  return vfThumbnailWarnEmit;
}

function wrapOesVariant(origOes, opts = {}) {
  if (typeof origOes !== 'function') {
    throw new TypeError('wrapOesVariant requires origOes function');
  }
  const isActive = opts.isActive || (() => true);

  async function vfThumbnailOesVariant(args) {
    if (!isActive() || !args || typeof args !== 'object' || typeof args.emit !== 'function') {
      return origOes.call(this, args);
    }
    return origOes.call(this, { ...args, emit: wrapThumbnailEmit(args.emit, opts) });
  }

  Object.defineProperty(vfThumbnailOesVariant, '__vfThumbnailFallbackFix', { value: VERSION });
  return vfThumbnailOesVariant;
}

// Openlux edits (= with reference image) get a fixed 3:2 size from the stock renderer; the later 16:9 crop then cuts off
// headlines. Only thumbnail requests in 16:9 are changed, b-roll stills keep the stock size (pan room).
function wrapOpenluxThumbnailSize({ render, http }, opts = {}) {
  if (typeof render !== 'function' || typeof http !== 'function') {
    throw new TypeError('wrapOpenluxThumbnailSize requires render and http functions');
  }
  const isActive = opts.isActive || (() => true);
  const getCfg = opts.getCfg || createConfigReader(opts.knobFile, opts.now);
  const stats = opts.stats || makeStats();
  const store = new AsyncLocalStorage();

  async function vfThumbnailRender(args) {
    if (!isActive() || args?.route?.provider !== OPENLUX_ID || args?.usageMeta?.category !== 'thumbnails') {
      return render.apply(this, arguments);
    }
    try {
      const wide = args.aspectRatio === '16:9' && getCfg().enabled && getCfg().native16x9;
      const out = wide
        ? await store.run({ wide: true }, () => render.apply(this, arguments))
        : await render.apply(this, arguments);
      stats.openluxImages++;
      stats.lastOpenluxAt = new Date().toISOString();
      return out;
    } catch (error) {
      stats.openluxFailed++;
      stats.lastOpenluxError = String(error?.message || error).slice(0, 240);
      throw error;
    }
  }

  async function vfThumbnailHttp(url, request, ...rest) {
    const form = request?.form;
    if (!store.getStore()?.wide || !OPENLUX_EDITS.test(String(url)) || typeof form?.set !== 'function') {
      return http.call(this, url, request, ...rest);
    }
    const stockSize = form.get('size');
    form.set('size', SIZE_16X9);
    try {
      const out = await http.call(this, url, request, ...rest);
      stats.native16x9++;
      return out;
    } catch (error) {
      const status = Number(error?.detail?.status || /^http_(\d+)$/.exec(error?.code || '')?.[1]);
      const text = `${error?.message || ''} ${JSON.stringify(error?.detail ?? '')}`;
      if (status !== 400 || !/size|resolution|dimension/i.test(text) || !stockSize) throw error;
      stats.sizeRefused++;
      form.set('size', stockSize);
      return http.call(this, url, request, ...rest);
    }
  }

  for (const [wrapped, original] of [[vfThumbnailRender, render], [vfThumbnailHttp, http]]) {
    Object.defineProperty(wrapped, '__vfThumbnailFallbackFix', { value: VERSION });
    Object.defineProperty(wrapped, 'original', { value: original });
  }
  return { render: vfThumbnailRender, http: vfThumbnailHttp };
}

function install({
  getMYn = null,
  setMYn = null,
  getWFa = null,
  setWFa = null,
  getOes = null,
  setOes = null,
  getImage = null,
  setImage = null,
  deps = {},
  knobFile = KNOB,
  now = Date.now,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfThumbnailFallbackFix?.active) {
    try { globalThis.__vfThumbnailFallbackFix.uninstall(); } catch {}
  }

  let active = true;
  const stats = makeStats();
  const getCfg = createConfigReader(knobFile, now);
  const sharedOpts = { isActive: () => active, getCfg, stats, knobFile, now };

  let origMYn = null;
  let wrappedMYn = null;
  let mynPatched = false;
  if (typeof getMYn === 'function' && typeof setMYn === 'function') {
    origMYn = getMYn();
    if (typeof origMYn === 'function') {
      wrappedMYn = wrapPipelineThumbnailRoutes(origMYn, deps, sharedOpts);
      setMYn(wrappedMYn);
      mynPatched = true;
    }
  }

  let origWFa = null;
  let wrappedWFa = null;
  let wfaPatched = false;
  if (typeof getWFa === 'function' && typeof setWFa === 'function') {
    origWFa = getWFa();
    if (typeof origWFa === 'function') {
      wrappedWFa = wrapStudioThumbnailRoutes(origWFa, deps, sharedOpts);
      setWFa(wrappedWFa);
      wfaPatched = true;
    }
  }

  let origOes = null;
  let wrappedOes = null;
  let oesPatched = false;
  if (typeof getOes === 'function' && typeof setOes === 'function') {
    origOes = getOes();
    if (typeof origOes === 'function') {
      wrappedOes = wrapOesVariant(origOes, sharedOpts);
      setOes(wrappedOes);
      oesPatched = true;
    }
  }

  let origImage = null;
  let wrappedImage = null;
  let imagePatched = false;
  if (typeof getImage === 'function' && typeof setImage === 'function') {
    origImage = getImage();
    wrappedImage = wrapOpenluxThumbnailSize(origImage, sharedOpts);
    setImage(wrappedImage);
    imagePatched = true;
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    if (mynPatched && typeof setMYn === 'function' && origMYn) {
      if (typeof getMYn !== 'function' || getMYn() === wrappedMYn) setMYn(origMYn);
    }
    if (wfaPatched && typeof setWFa === 'function' && origWFa) {
      if (typeof getWFa !== 'function' || getWFa() === wrappedWFa) setWFa(origWFa);
    }
    if (oesPatched && typeof setOes === 'function' && origOes) {
      if (typeof getOes !== 'function' || getOes() === wrappedOes) setOes(origOes);
    }
    if (imagePatched && getImage().render === wrappedImage.render && getImage().http === wrappedImage.http) setImage(origImage);
    if (publishGlobal && globalThis.__vfThumbnailFallbackFix === api) {
      delete globalThis.__vfThumbnailFallbackFix;
    }
    return true;
  }

  const api = {
    active: true,
    version: VERSION,
    mynPatched,
    wfaPatched,
    oesPatched,
    imagePatched,
    stats,
    wrappedMYn,
    wrappedWFa,
    wrappedOes,
    wrapOesVariant: fn => wrapOesVariant(fn, sharedOpts),
    wrapThumbnailEmit: fn => wrapThumbnailEmit(fn, sharedOpts),
    wrapPipelineThumbnailRoutes: (fn, d) => wrapPipelineThumbnailRoutes(fn, d || deps, sharedOpts),
    wrapStudioThumbnailRoutes: (fn, d) => wrapStudioThumbnailRoutes(fn, d || deps, sharedOpts),
    uninstall,
  };

  if (publishGlobal) globalThis.__vfThumbnailFallbackFix = api;
  return api;
}

function attachGuard(guard, opts = {}) {
  if (!guard || typeof guard.wrapVariant !== 'function' || guard.__vfThumbFallbackAttached) return guard;
  const origWrapVariant = guard.wrapVariant.bind(guard);
  guard.wrapVariant = function vfThumbFallbackWrapVariant(original) {
    return wrapOesVariant(origWrapVariant(original), opts);
  };
  Object.defineProperty(guard, '__vfThumbFallbackAttached', { value: true });
  return guard;
}

module.exports = {
  VERSION,
  KNOB,
  DEFAULTS,
  OPENAI_ID,
  OPENAI_MODEL,
  OPENLUX_ID,
  OPENLUX_DEFAULT_MODEL,
  readKnob,
  baseRouteId,
  isInstanceRouteId,
  dedupeById,
  isNonFatalThumbnailSkipMessage,
  wrapPipelineThumbnailRoutes,
  wrapStudioThumbnailRoutes,
  wrapThumbnailEmit,
  wrapOesVariant,
  wrapOpenluxThumbnailSize,
  attachGuard,
  install,
};
