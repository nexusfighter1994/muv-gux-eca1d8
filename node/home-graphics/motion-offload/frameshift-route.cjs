'use strict';
// ONE routing point for every Frameshift render of a running process: wraps the
// @vidforge/frameshift package `render` binding. Alpha MOV overlays and opaque MP4
// motion go to the Home GPU through the current hooks; everything else, and every
// Home failure, runs the original renderer with its FULL deadline. Validity equals
// binding.render/renderOverlay: licensed job, native scope and live frameshift lease.
// Server fallbacks run inside `bypass` so a fallback is never offered to Home twice.
const { AsyncLocalStorage } = require('node:async_hooks');
let _motionUndici = null;
function getMotionFetch() {
  if (_motionUndici) return _motionUndici;
  try {
    const undici = require('undici');
    if (undici && typeof undici.Agent === 'function' && typeof undici.fetch === 'function') {
      const dispatcher = new undici.Agent({ headersTimeout: 660000, bodyTimeout: 660000, connectTimeout: 15000 });
      _motionUndici = (url, init = {}) => undici.fetch(url, { ...init, dispatcher });
      return _motionUndici;
    }
  } catch { /* fall back to global fetch */ }
  _motionUndici = fetch;
  return _motionUndici;
}

const bypass = new AsyncLocalStorage();
// Upper bound of parallel Home renders (the Home graphics gate has 14 slots since 2026-11-05).
// 2026-11-17 owner: "erhoehe dann wenigstens auf 9" -> bound 8 -> 14; the live value is motionSlots.
const MAX_SLOTS = 14;
// Probe admission cool-down: this many offers in a row ending on the server pause the probe.
const PROBE_MISSES = 3, PROBE_COOLDOWN_MS = 60000;
// Only Home failures and ineligible offers count; busy/disabled/scope refusals say nothing about Home.
const NO_MISS = new Set(['home_busy', 'low_home_busy', 'home_disabled', 'home_unready', 'no_scope', 'license_mismatch', 'no_frameshift_lease', 'lease_inactive']);
// The PC Boost probe (every 3 s) says Home is unreachable: skip the 5 s health wait per graphic.
const homeUnready = () => {
  const caps = globalThis.__vfHomeCapabilities;
  return caps?.ready === false && Number.isFinite(caps.checkedAt) && Date.now() - caps.checkedAt < 30000;
};
const MAIN = /<[a-zA-Z][^>]*\bdata-composition-id\s*=\s*(["'])main\1[^>]*>/g;
// Localized jobs render <html lang="ko"> and a second <style>body *{unicode-bidi:plaintext}</style>;
// opaqueDuration never required either (2026-11-05). The HTML itself is passed to Home unchanged.
const ALPHA_HEADER = /^<!doctype html>\s*<html(?: lang="[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?")?>\s*<head>\s*<meta charset="utf-8">\s*(?:<style>[^<]*<\/style>\s*)+<\/head>\s*<body>\s*<div id="root" data-composition-id="main" data-start="0" data-duration="([0-9]+(?:\.[0-9]+)?)" data-width="1920" data-height="1080">/;

function opaqueDuration(html) {
  if (typeof html !== 'string' || html.length > 2 * 1024 * 1024) return null;
  const tags = html.match(MAIN);
  if (!tags || tags.length !== 1) return null;
  const m = /\bdata-duration\s*=\s*(["'])([^"']*)\1/.exec(tags[0]);
  const value = m ? Number(m[2]) : NaN;
  return Number.isFinite(value) && value > 0 && value <= 15 ? value : null;
}
// Same recognizer as binding.mjs overlayDuration (original Za overlay header only).
function alphaDuration(html) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > 2 * 1024 * 1024) return null;
  const root = ALPHA_HEADER.exec(html);
  if (!root || (html.match(/\bdata-composition-id\s*=/gi) || []).length !== 1) return null;
  const d = Number(root[1]);
  return Number.isFinite(d) && d > 0 && d <= 15 ? d : null;
}

// Mirrors alpha-hook.mjs eligible() so a refusal is visible with its reason.
const ALPHA_KEYS = new Set(['compositionHtml', 'renderOnlyHtml', 'assets', 'fps', 'resolution', 'workers',
  'quality', 'format', 'timeoutMs', 'stallTimeoutMs', 'targetPath', 'workDir', 'signal', 'onProgress', 'onStatus']);
function alphaShape(o) {
  if (o.fps !== 24) return 'alpha_fps_' + o.fps;
  if (o.resolution !== '1920x1080') return 'alpha_resolution';
  if (!['draft', 'standard', 'high'].includes(o.quality ?? 'standard')) return 'alpha_quality_' + o.quality;
  if (typeof o.targetPath !== 'string' || typeof o.workDir !== 'string') return 'alpha_paths';
  const extra = Object.keys(o).filter(k => !ALPHA_KEYS.has(k));
  if (extra.length) return 'alpha_option_' + extra.sort().join('+');
  if (!Array.isArray(o.assets ?? [])) return 'alpha_assets';
  const bad = (o.assets ?? []).find(a => !a || typeof a.localPath !== 'string' || Object.keys(a).some(k => !['filename', 'localPath'].includes(k)));
  if (bad) return 'alpha_asset_keys_' + Object.keys(bad || {}).sort().join('+');
  return null;
}

// Native leases often carry no AbortSignal (Me.run without signal). Then a watchdog
// polls the SAME validity check and aborts the Home render as soon as the lease,
// license or job is gone; native cancellation semantics stay authoritative.
function leaseSignal(signals, valid, pollMs = 2000) {
  const list = signals.filter(Boolean);
  const controller = new AbortController();
  const timer = setInterval(() => {
    let ok = false;
    try { ok = valid(); } catch { ok = false; }
    if (!ok) controller.abort(Object.assign(Error('native render scope ended'), { noFallback: true }));
  }, pollMs);
  timer.unref?.();
  return { signal: AbortSignal.any([...list, controller.signal]), stop: () => clearInterval(timer), watchdog: list.length === 0 };
}

function createFrameshiftRoute({ RU, getStore, mF, jp, getJobs, Xl, isJobAborted, getConfig, loadOpaque, loadAlpha,
  opaqueUrl, alphaUrl, reserveRatio = 0.3, healthTimeoutMs = 5000, maxSamples = 12, maxRemote = 2, bypass: sharedBypass, setOfferable,
  getBurst = () => globalThis.__vfBurst, loadPod, podUrl }) {
  // A route rebuilt in a running server must keep the bypass scope of the routes it replaces.
  const scope = sharedBypass || bypass;
  if (typeof scope?.run !== 'function' || typeof scope?.getStore !== 'function') throw new TypeError('bypass must be an AsyncLocalStorage');
  // Persisted install runs before the native scheduler initialises: accept a getter.
  if (!jp && typeof getJobs === 'function') jp = { get: id => getJobs()?.get?.(id) };
  // At most motionSlots offers are in flight: extra concurrent offers would upload, get
  // "busy" and briefly inflate the +1 capacity. They go straight to the server instead.
  // Last Home exchanges (path, status, Home error text, duration) for diagnosis.
  const homeLog = [];
  const classifyHomeFailure = (status, error, ms) => {
    const msg = String(error || '');
    if (/timeout|aborted/i.test(msg)) return 'timeout';
    if (status === 503) return (typeof ms === 'number' && ms > 20000) ? 'http_503_render_error' : 'http_503_busy';
    if (typeof status === 'number' && status >= 400) return 'http_' + status;
    if (/fetch failed|ECONN|socket|reset|headers/i.test(msg)) return 'network';
    return 'other';
  };
  const failureReasons = {};
  let lastFailure = null;
  const logHome = entry => {
    const rec = { at: new Date().toISOString(), ...entry };
    homeLog.push(rec);
    if (homeLog.length > 30) homeLog.shift();
    if (rec.method === 'POST' && rec.path === '/motion/render' && (rec.status == null || rec.status >= 400)) {
      const reason = classifyHomeFailure(rec.status, rec.error, rec.ms);
      failureReasons[reason] = (failureReasons[reason] || 0) + 1;
      lastFailure = { at: rec.at, path: rec.path, status: rec.status, ms: rec.ms, reason, error: rec.error || null };
      console.warn('[home-motion] remote render failed', JSON.stringify(lastFailure));
    }
  };
  const tracedFetch = async (url, init = {}) => {
    const started = Date.now(), path = new URL(url).pathname.replace(/[a-f0-9]{32}/, ':id');
    try {
      const response = await getMotionFetch()(url, init);
      if (!response.ok) {
        let text = '';
        try { text = (await response.clone().text()).slice(0, 300); } catch { /* body unavailable */ }
        logHome({ path, method: init.method || 'GET', status: response.status, ms: Date.now() - started, error: text });
      } else if (path !== '/motion/health' && path !== '/map/health') {
        logHome({ path, method: init.method || 'GET', status: response.status, ms: Date.now() - started });
      }
      return response;
    } catch (error) {
      logHome({ path, method: init.method || 'GET', status: null, ms: Date.now() - started, error: String(error?.message || error).slice(0, 200) });
      throw error;
    }
  };
  let inflight = 0;
  // Live PC Boost settings (motionSlots / motionHomeShare); invalid values keep the fixed defaults.
  const slotsFor = s => (Number.isSafeInteger(s?.motionSlots) && s.motionSlots >= 1 && s.motionSlots <= MAX_SLOTS ? s.motionSlots : maxRemote);
  const ratioFor = s => (Number.isSafeInteger(s?.motionHomeShare) && s.motionHomeShare >= 50 && s.motionHomeShare <= 90
    ? (100 - s.motionHomeShare) / 100 : reserveRatio);
  // Home share of the deadline for the hooks (0.5..2, above 1 = longer than the server deadline).
  const shareFor = s => (Number.isSafeInteger(s?.motionHomeShare) && s.motionHomeShare >= 50 && s.motionHomeShare <= 200
    ? s.motionHomeShare / 100 : null);
  const takeSlot = settings => {
    const limit = slotsFor(settings);
    stats.limits = { slots: limit, reserveRatio: ratioFor(settings), homeShare: shareFor(settings) };
    return inflight < limit ? (inflight++, true) : false;
  };
  const giveSlot = () => {
    inflight = Math.max(0, inflight - 1);
    // A free Home slot may re-open the probe admission: let the scheduler look again.
    try { globalThis.__vfPcBoostWake?.(); } catch { /* best effort */ }
  };
  // Probe admission: while Home could take one more render, the scheduler admits ONE extra
  // frameshift render (remote-active) that is offered here. Off while the PC is not verified
  // ready, all slots are taken, or recent offers kept ending on the server (cool-down).
  let misses = 0, coolUntil = 0, cached = { at: 0, settings: null };
  const liveSettings = () => {
    const now = Date.now();
    if (now - cached.at > 2000) {
      let settings = null;
      try { settings = getConfig()?.getSettings?.() ?? null; } catch { /* configuration closed */ }
      cached = { at: now, settings };
    }
    return cached.settings;
  };
  const offerable = () => {
    const settings = liveSettings(), caps = globalThis.__vfHomeCapabilities, now = Date.now();
    const home = caps?.ready === true && now - caps.checkedAt < 20000 && inflight < slotsFor(settings);
    return settings?.homeMotion === true && now >= coolUntil && (home || podFree());
  };
  // Target of one offer: a Home slot first, else a free RunPod burst slot, else the server.
  const podFree = () => { try { const b = getBurst?.()?.backend?.(); return Boolean(b) && b.inflight < b.slots; } catch { return false; } };
  const takeTarget = settings => {
    if (!homeUnready() && takeSlot(settings)) return { type: 'home' };
    let lease = null;
    try { lease = getBurst?.()?.acquire?.() ?? null; } catch { lease = null; }
    return lease ? { type: 'pod', lease } : null;
  };
  const giveTarget = target => {
    if (target?.type === 'home') giveSlot();
    else if (target?.type === 'pod') { target.lease.release(); try { globalThis.__vfPcBoostWake?.(); } catch { /* best effort */ } }
  };
  const hit = () => { misses = 0; };
  const miss = () => {
    if (++misses < PROBE_MISSES) return;
    misses = 0;
    coolUntil = Date.now() + PROBE_COOLDOWN_MS;
    stats.probeCooldowns = (stats.probeCooldowns || 0) + 1;
  };
  if (!loadOpaque && typeof opaqueUrl === 'string') loadOpaque = () => import(opaqueUrl);
  if (!loadAlpha && typeof alphaUrl === 'string') loadAlpha = () => import(alphaUrl);
  if (!loadPod) loadPod = typeof podUrl === 'string' ? () => import(podUrl) : () => import('./pod-hook.mjs');
  for (const [name, fn] of Object.entries({ RU, getStore, mF, Xl, isJobAborted, getConfig, loadOpaque, loadAlpha })) {
    if (typeof fn !== 'function') throw new TypeError(name + ' must be a function');
  }
  if (!jp || typeof jp.get !== 'function') throw new TypeError('jp must be a Map');
  const stats = { calls: 0, bypassed: 0, alpha: { tried: 0, home: 0, native: 0 }, opaque: { tried: 0, home: 0, native: 0 }, pod: { tried: 0, home: 0, native: 0 },
    errors: 0, active: 0, reasons: {}, samples: [], last: null };
  // Whole-route active includes native fallbacks after their Home target was released.
  Object.defineProperty(stats, 'homeInFlight', { enumerable: true, get: () => inflight });
  Object.defineProperty(stats, 'failureReasons', { enumerable: true, get: () => ({ ...failureReasons }) });
  Object.defineProperty(stats, 'lastFailure', { enumerable: true, get: () => lastFailure });
  const reject = (reason, options) => {
    stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
    if (!NO_MISS.has(reason)) miss();
    if (stats.samples.length < maxSamples) {
      stats.samples.push({ reason, at: new Date().toISOString(), format: options?.format ?? null, workers: options?.workers ?? null,
        keys: options ? Object.keys(options).sort() : null, assetKeys: [...new Set((options?.assets || []).flatMap(a => Object.keys(a || {})))] });
    }
    return null;
  };

  function context() {
    const scope = getStore(), jobId = scope?.jobId, lane = mF('frameshift');
    return { jobId, scope, lane, lease: scope?.leases?.get(lane), licensed: RU(),
      outerSignal: Xl(), checkAbort: () => jp.get(jobId)?.checkAbort?.(), isAborted: () => isJobAborted(jobId) };
  }
  function validFor(ctx) {
    return () => {
      ctx.checkAbort();
      const scope = getStore();
      return typeof ctx.jobId === 'string' && !!ctx.jobId && ctx.licensed === ctx.jobId && RU() === ctx.jobId
        && scope === ctx.scope && scope?.jobId === ctx.jobId && scope?.lanes?.has(ctx.lane)
        && scope?.leases?.get(ctx.lane) === ctx.lease && ctx.lease?.resourceKey === 'frameshift'
        && ctx.lease.released === false && ctx.lease.parked === false && !ctx.isAborted();
    };
  }
  function whyInvalid(ctx) {
    const scope = getStore();
    if (RU() !== ctx.jobId) return 'license_changed';
    if (scope !== ctx.scope) return 'scope_changed';
    if (!scope?.lanes?.has(ctx.lane)) return 'lane_missing';
    if (scope?.leases?.get(ctx.lane) !== ctx.lease) return 'lease_changed';
    if (ctx.lease?.released !== false) return 'lease_released_' + ctx.lease?.released;
    if (ctx.lease?.parked !== false) return 'lease_parked_' + ctx.lease?.parked;
    if (ctx.isAborted()) return 'job_aborted';
    return 'unknown';
  }
  function precheck(ctx, options) {
    const c = getConfig();
    ctx.settings = c?.getSettings?.();
    if (!c || ctx.settings?.homeMotion !== true) return reject('home_disabled', options);
    if (!ctx.jobId) return reject('no_scope', options);
    if (ctx.licensed !== ctx.jobId) return reject('license_mismatch', options);
    if (ctx.lease?.resourceKey !== 'frameshift') return reject('no_frameshift_lease', options);
    if (ctx.lease.released || ctx.lease.parked) return reject('lease_inactive', options);
    return c;
  }

  // vf-custom:ca-finish-strip-v1 (2026-11-28): when VIDFORGE_CA_FINISH=0, also strip
  // pre-authored/checkpointed #vf-bloom filter rules at render/materialize time so in-flight
  // dark custom_animations do not spend 60 s/frame in software Chromium (6x speedup).
  const stripBloomHtml = html => {
    if (typeof html !== 'string' || String(process.env.VIDFORGE_CA_FINISH ?? '').trim() !== '0') return html;
    if (!html.includes('filter:url(#vf-bloom)')) return html;
    const cleaned = html.replace(/#vf-fin\{position:absolute;inset:0;filter:url\(#vf-bloom\)\}/g, '#vf-fin{position:absolute;inset:0}');
    if (cleaned !== html) stats.bloomStripped = (stats.bloomStripped || 0) + 1;
    return cleaned;
  };

  function wrap(original) {
    if (typeof original !== 'function') throw new TypeError('original must be a function');
    if (original.__vfFrameshiftRoute) return original;
    const routed = async function render(options) {
      stats.calls++;
      if (options && typeof options.compositionHtml === 'string') {
        const cleaned = stripBloomHtml(options.compositionHtml);
        if (cleaned !== options.compositionHtml) options = { ...options, compositionHtml: cleaned };
      }
      const self = this, native = o => {
        const run = () => scope.run(true, () => Reflect.apply(original, self, [o]));
        return globalThis.__vfHomeMotionQueue ? globalThis.__vfHomeMotionQueue.native(run) : run();
      };
      if (scope.getStore()) { stats.bypassed++; return native(options); }
      const format = options?.format;
      const kind = format === 'mov' ? 'alpha' : (format === undefined || format === 'mp4') ? 'opaque' : null;
      if (!kind) { reject('format_' + format, options); return native(options); }
      const workers = options?.workers ?? 1;
      if (!Number.isInteger(workers) || workers < 1 || workers > 3) { reject('workers_' + workers, options); return native(options); }
      const ctx = context(), c = precheck(ctx, options);
      if (!c) return native(options);
      const duration = kind === 'alpha' ? alphaDuration(options.compositionHtml) : opaqueDuration(options.compositionHtml);
      if (duration === null) { reject(kind + '_composition', options); return native(options); }
      const shape = kind === 'alpha' ? alphaShape(options) : null;
      if (shape) { reject(shape, options); return native(options); }
      const valid = validFor(ctx);
      let validNow = false;
      try { validNow = valid(); } catch { validNow = false; }
      if (!validNow) { reject('invalid_' + whyInvalid(ctx), options); return native(options); }
      const target = takeTarget(ctx.settings);
      if (!target) { reject(homeUnready() ? 'home_unready' : 'home_busy', null); return native(options); }
      const watch = leaseSignal([ctx.lease?.signal, ctx.outerSignal, options?.signal], valid), signal = watch.signal;
      if (watch.watchdog) stats.watchdog = (stats.watchdog || 0) + 1;
      const bucket = target.type === 'pod' ? stats.pod : stats[kind];
      bucket.tried++; stats.active++;
      let usedNative = false;
      const fallback = o => { usedNative = true; miss(); giveTarget(target); return native(o); };
      const shared = { ...c, fetchImpl: c.fetchImpl ?? tracedFetch, token: c.getToken(), permitted: valid, nativeReserveRatio: ratioFor(ctx.settings), homeShare: shareFor(ctx.settings), healthTimeoutMs, freshNativeBudget: true };
      try {
        let result;
        if (target.type === 'pod') {
          const { createPodHook } = await loadPod();
          result = await createPodHook(fallback, { lease: target.lease, kind, permitted: valid, nativeReserveRatio: ratioFor(ctx.settings),
            homeShare: shareFor(ctx.settings) })(options, { duration, signal });
        } else if (kind === 'alpha') {
          const { createAlphaHook } = await loadAlpha();
          result = await createAlphaHook(fallback, shared)(options, { kind: 'frameshift-alpha-v1', duration, signal });
        } else {
          const { createMotionHook } = await loadOpaque();
          result = await createMotionHook(fallback, shared)(options, { signal, duration });
        }
        if (usedNative) bucket.native++;
        else { hit(); bucket.home++; stats.last = { kind, jobId: ctx.jobId, at: new Date().toISOString(), path: options.targetPath };
          try { globalThis.__vfHomeMotionEvents?.record({ ...stats.last, backend: target.type }); } catch {}
        }
        return result;
      } catch (error) { stats.errors++; throw error; }
      finally { watch.stop(); if (!usedNative) giveTarget(target); stats.active--; }
    };
    routed.__vfFrameshiftRoute = true;
    routed.original = original;
    return routed;
  }
  // ---- Low level: renders whose callers captured the ORIGINAL package render ----
  // The original render materializes + validates on the server, then calls the live
  // `runRender` binding. That call is offered to Home with the exact composition,
  // render-only markup and media the server would have rendered.
  const compositions = new Map();
  stats.low = { calls: 0, tried: 0, home: 0, native: 0 };
  function wrapMaterialize(original) {
    if (typeof original !== 'function') throw new TypeError('original must be a function');
    if (original.__vfFrameshiftRoute) return original;
    const wrapped = async function materializeProject(workDir, compositionHtml, ...rest) {
      compositionHtml = stripBloomHtml(compositionHtml);
      const paths = await Reflect.apply(original, this, [workDir, compositionHtml, ...rest]);
      try {
        if (paths?.projectDir && typeof compositionHtml === 'string') {
          compositions.set(paths.projectDir, { html: compositionHtml, mediaDir: paths.mediaDir, artifactsDir: paths.artifactsDir });
          while (compositions.size > 800) compositions.delete(compositions.keys().next().value);
        }
      } catch { /* Recording never affects the native render. */ }
      return paths;
    };
    wrapped.__vfFrameshiftRoute = true;
    wrapped.original = original;
    return wrapped;
  }
  async function lowOptions(args, rec) {
    const fsp = require('node:fs/promises'), path = require('node:path');
    const index = await fsp.readFile(path.join(args.projectDir, 'index.html'), 'utf8');
    let renderOnlyHtml = '';
    if (index !== rec.html) {
      // Inverse of withRenderOnlyHtml(): markup + "\n" inserted before the last </body>.
      const at = rec.html.search(/<\/body>(?![\s\S]*<\/body>)/i);
      if (at < 0) return 'low_render_only_shape';
      const head = rec.html.slice(0, at), tail = rec.html.slice(at);
      if (!index.startsWith(head) || !index.endsWith('\n' + tail) || index.length < rec.html.length + 1) return 'low_render_only_shape';
      renderOnlyHtml = index.slice(at, index.length - tail.length - 1);
    }
    const entries = await fsp.readdir(rec.mediaDir, { withFileTypes: true }).catch(() => []);
    if (entries.some(e => !e.isFile())) return 'low_media_layout';
    const tag = (rec.html.match(MAIN) || [])[0] || '';
    const width = /\bdata-width\s*=\s*(["'])(\d+)\1/.exec(tag)?.[2], height = /\bdata-height\s*=\s*(["'])(\d+)\1/.exec(tag)?.[2];
    if (width !== '1920' || height !== '1080') return 'low_resolution';
    return { compositionHtml: rec.html, renderOnlyHtml, fps: args.fps, resolution: '1920x1080',
      assets: entries.map(e => ({ filename: e.name, localPath: path.join(rec.mediaDir, e.name) })),
      ...(args.workers ? { workers: args.workers } : {}), ...(args.quality ? { quality: args.quality } : {}),
      targetPath: args.outputPath, workDir: path.dirname(rec.artifactsDir || args.projectDir), timeoutMs: args.timeoutMs ?? 600000,
      ...(args.format === 'mov' ? { format: 'mov' } : {}) };
  }
  function wrapRunRender(original) {
    if (typeof original !== 'function') throw new TypeError('original must be a function');
    if (original.__vfFrameshiftRoute) return original;
    const wrapped = async function runRender(args) {
      const self = this, passthrough = () => {
        const run = () => scope.run(true, () => Reflect.apply(original, self, [args]));
        return globalThis.__vfHomeMotionQueue ? globalThis.__vfHomeMotionQueue.native(run) : run();
      };
      if (scope.getStore()) return passthrough();
      stats.low.calls++;
      const rec = compositions.get(args?.projectDir);
      if (args?.projectDir) compositions.delete(args.projectDir);
      if (args?.projectDir && String(process.env.VIDFORGE_CA_FINISH ?? '').trim() === '0') {
        try {
          const fs = require('node:fs'), path = require('node:path');
          if (rec && typeof rec.html === 'string') rec.html = stripBloomHtml(rec.html);
          const idxPath = path.join(args.projectDir, 'index.html');
          const cur = fs.readFileSync(idxPath, 'utf8');
          const cleaned = stripBloomHtml(cur);
          if (cleaned !== cur) fs.writeFileSync(idxPath, cleaned, 'utf8');
        } catch { /* best effort */ }
      }
      if (!rec) { reject('low_no_composition', null); return passthrough(); }
      const kind = args.format === 'mov' ? 'alpha' : args.format === 'mp4' ? 'opaque' : null;
      if (!kind) { reject('low_format_' + args.format, null); return passthrough(); }
      const workers = args.workers ?? 1;
      if (!Number.isInteger(workers) || workers < 1 || workers > 3) { reject('low_workers_' + workers, null); return passthrough(); }
      const ctx = context(), c = precheck(ctx, null);
      if (!c) return passthrough();
      const duration = kind === 'alpha' ? alphaDuration(rec.html) : opaqueDuration(rec.html);
      if (duration === null) { reject('low_' + kind + '_composition', null); return passthrough(); }
      let options;
      try { options = await lowOptions(args, rec); } catch { options = 'low_read_failed'; }
      if (typeof options === 'string') { reject(options, null); return passthrough(); }
      const shape = kind === 'alpha' ? alphaShape(options) : null;
      if (shape) { reject('low_' + shape, options); return passthrough(); }
      const valid = validFor(ctx);
      let validNow = false, why = null;
      try { validNow = valid(); } catch { why = 'low_scope_aborted'; }
      if (!validNow) { reject(why || 'low_invalid_' + whyInvalid(ctx), null); return passthrough(); }
      const target = takeTarget(ctx.settings);
      if (!target) { reject(homeUnready() ? 'home_unready' : 'low_home_busy', null); return passthrough(); }
      const watch = leaseSignal([ctx.lease?.signal, ctx.outerSignal, args.signal], valid), signal = watch.signal;
      if (watch.watchdog) stats.watchdog = (stats.watchdog || 0) + 1;
      stats.low.tried++; stats.active++;
      if (target.type === 'pod') stats.pod.tried++;
      let usedNative = false, nativeResult;
      // Release the Home/pod slot before the (long) server render so the next offer can use it.
      const fallback = async () => { usedNative = true; miss(); giveTarget(target); nativeResult = await passthrough(); return nativeResult; };
      const shared = { ...c, fetchImpl: c.fetchImpl ?? tracedFetch, token: c.getToken(), permitted: valid, nativeReserveRatio: ratioFor(ctx.settings), homeShare: shareFor(ctx.settings), healthTimeoutMs, freshNativeBudget: true };
      try {
        if (target.type === 'pod') {
          const { createPodHook } = await loadPod();
          await createPodHook(fallback, { lease: target.lease, kind, permitted: valid, nativeReserveRatio: ratioFor(ctx.settings),
            homeShare: shareFor(ctx.settings) })(options, { duration, signal });
        } else if (kind === 'alpha') {
          const { createAlphaHook } = await loadAlpha();
          await createAlphaHook(fallback, shared)(options, { kind: 'frameshift-alpha-v1', duration, signal });
        } else {
          const { createMotionHook } = await loadOpaque();
          await createMotionHook(fallback, shared)(options, { signal, duration });
        }
        if (usedNative) { stats.low.native++; if (target.type === 'pod') stats.pod.native++; return nativeResult; }
        hit();
        stats.low.home++;
        if (target.type === 'pod') stats.pod.home++;
        stats.last = { kind: 'low-' + kind, jobId: ctx.jobId, at: new Date().toISOString(), path: args.outputPath };
        try { globalThis.__vfHomeMotionEvents?.record({ ...stats.last, backend: target.type }); } catch {}
        return { code: 0, timedOut: false, stdout: '', stderr: '' };
      } catch (error) { stats.errors++; throw error; }
      finally { watch.stop(); if (!usedNative) giveTarget(target); stats.active--; }
    };
    wrapped.__vfFrameshiftRoute = true;
    wrapped.original = original;
    return wrapped;
  }
  // Persisted entry: build-time trampolines in @vidforge/frameshift call route.call().
  const wrappers = { render: wrap, runRender: wrapRunRender, materializeProject: wrapMaterialize };
  const memo = new Map();
  function call(name, original, self, args) {
    let entry = memo.get(name);
    if (!entry || entry.original !== original) memo.set(name, entry = { original, wrapped: wrappers[name](original) });
    return Reflect.apply(entry.wrapped, self, args);
  }
  if (typeof setOfferable === 'function') setOfferable(offerable);
  return { wrap, wrapMaterialize, wrapRunRender, call, stats, bypass: scope, compositions, homeLog, offerable };
}

module.exports = { createFrameshiftRoute, opaqueDuration, alphaDuration, bypass };
