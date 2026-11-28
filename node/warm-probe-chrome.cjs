'use strict';
// vf-custom:warm-probe-chrome-v2 (2026-11-28)
// Reuses a warm headless Chromium browser (isolated BrowserContext per probe) for ASo SFX probes,
// contract-gate animation checks, and scene-probe checks instead of cold-launching Chromium each time.
// v2 (2026-11-28):
// - IDLE_MS 90s -> 600s (10 min) so warm Chromium actually gets reused across probes.
// - MATCH_HOME includes scene-probe-chrome-.
// - Rewrites executablePath '/usr/bin/chromium' -> '/usr/lib/chromium/chromium' to skip Debian's
//   /etc/chromium.d/default-flags (--enable-gpu-rasterization) while keeping full Chromium API compat.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const VERSION = 'warm-probe-chrome-v2';
const MAX_USES = 40;
const MAX_CONCURRENT = 4;
const IDLE_MS = 600000;
const CLOSE_TIMEOUT_MS = 5000;
const MATCH_HOME = /\/(?:sfx-probe|contract-gate|scene-probe)-chrome-/;
const WRAPPER_CHROMIUM_PATH = '/usr/bin/chromium';
const DIRECT_CHROMIUM_PATH = '/usr/lib/chromium/chromium';

function isPoolable(options) {
  return !!(options && typeof options === 'object'
    && options.headless === 'new'
    && typeof options.executablePath === 'string' && options.executablePath.length > 0
    && typeof options.env?.HOME === 'string' && MATCH_HOME.test(options.env.HOME));
}

function normalizeProbeOptions(options, existsFn = fs.existsSync) {
  if (!options || typeof options !== 'object') return options;
  if (options.executablePath === WRAPPER_CHROMIUM_PATH) {
    try {
      if (existsFn(DIRECT_CHROMIUM_PATH)) {
        return { ...options, executablePath: DIRECT_CHROMIUM_PATH };
      }
    } catch {}
  }
  return options;
}

function poolKey(options) {
  const args = Array.isArray(options.args) ? options.args : [];
  return `${options.executablePath}\0${JSON.stringify(args)}`;
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); t.unref?.(); }),
  ]).finally(() => clearTimeout(t));
}

function install(fromPath = '/app/server/dist/index.mjs', opts = {}) {
  const pup = opts.puppeteer || createRequire(fromPath)('puppeteer-core');
  const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const idleMs = Number.isFinite(opts.idleMs) && opts.idleMs > 0 ? opts.idleMs : IDLE_MS;
  const def = pup.default || pup;
  const proto = Object.getPrototypeOf(def);
  if (def.launch?.__vfWarmProbeVersion === VERSION && proto.launch?.__vfWarmProbeVersion === VERSION) {
    return globalThis.__vfWarmChromePool;
  }
  const origDefLaunch = def.launch?.__vfOrigLaunch || def.launch;
  const origProtoLaunch = proto.launch?.__vfOrigLaunch || proto.launch;
  const origLaunch = origDefLaunch || origProtoLaunch;

  const pools = new Map(); // key -> entry
  const stats = {
    version: VERSION,
    idleMs,
    hits: 0,
    coldFallbacks: 0,
    launches: 0,
    recycles: 0,
    idleCloses: 0,
    contextErrors: 0,
    rewrittenPaths: 0,
    activeLeases: 0,
    lastHitAt: null,
    lastError: null,
  };

  async function retireEntry(key, entry, reason) {
    if (entry.retired) return;
    entry.retired = true;
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (pools.get(key) === entry) pools.delete(key);
    if (reason === 'idle') stats.idleCloses++;
    else if (reason === 'recycle') stats.recycles++;
    const b = entry.browser;
    entry.browser = null;
    if (b) {
      try { await withTimeout(b.close(), CLOSE_TIMEOUT_MS); } catch {
        try { b.process?.()?.kill('SIGKILL'); } catch {}
      }
    }
    if (entry.tmpHome) {
      fs.rm(entry.tmpHome, { recursive: true, force: true }, () => {});
    }
  }

  function scheduleIdle(key, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.retired || entry.inFlight > 0) return;
    entry.idleTimer = setTimeout(() => {
      if (!entry.retired && entry.inFlight === 0) retireEntry(key, entry, 'idle');
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async function acquireWarmBrowser(receiver, options) {
    const key = poolKey(options);
    let entry = pools.get(key);
    if (entry && (entry.retired || entry.broken || (entry.browser && !entry.browser.connected))) {
      retireEntry(key, entry, 'broken');
      entry = null;
    }
    if (entry && (entry.uses >= MAX_USES || entry.inFlight >= MAX_CONCURRENT)) {
      if (entry.uses >= MAX_USES && entry.inFlight === 0) {
        retireEntry(key, entry, 'recycle');
        entry = null;
      } else {
        return null; // busy or draining -> let caller use cold fallback
      }
    }
    if (!entry) {
      entry = { browser: null, launching: null, tmpHome: null, uses: 0, inFlight: 0, retired: false, broken: false, idleTimer: null };
      pools.set(key, entry);
      entry.launching = (async () => {
        const tmpHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vf-warm-probe-chrome-'));
        entry.tmpHome = tmpHome;
        const launchOpts = {
          ...options,
          env: {
            ...options.env,
            HOME: tmpHome,
            XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
            XDG_CACHE_HOME: path.join(tmpHome, '.cache'),
          },
        };
        stats.launches++;
        const b = await origLaunch.call(receiver, launchOpts);
        b.once?.('disconnected', () => { entry.broken = true; if (entry.inFlight === 0) retireEntry(key, entry, 'disconnected'); });
        entry.browser = b;
        return b;
      })().catch(err => {
        entry.broken = true;
        stats.lastError = String(err?.message || err).slice(0, 200);
        retireEntry(key, entry, 'launch_error');
        throw err;
      });
    }
    entry.inFlight++;
    entry.uses++;
    stats.activeLeases++;
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    let realBrowser;
    try {
      realBrowser = entry.browser || await entry.launching;
      if (!realBrowser || !realBrowser.connected) throw new Error('warm browser not connected');
    } catch (err) {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      stats.activeLeases = Math.max(0, stats.activeLeases - 1);
      throw err;
    }

    const contexts = [];
    let closed = false;
    const lease = new Proxy(realBrowser, {
      get(target, prop, recv) {
        if (prop === 'newPage') {
          return async () => {
            if (closed) throw new Error('warm probe lease already closed');
            let ctx;
            try {
              ctx = await realBrowser.createBrowserContext();
              if (closed) { ctx.close().catch(() => {}); throw new Error('warm probe lease closed during context create'); }
              contexts.push(ctx);
              return await ctx.newPage();
            } catch (err) {
              stats.contextErrors++;
              stats.lastError = String(err?.message || err).slice(0, 200);
              if (ctx) ctx.close().catch(() => {});
              entry.broken = true;
              throw err;
            }
          };
        }
        if (prop === 'close') {
          return async () => {
            if (closed) return;
            closed = true;
            try {
              for (const ctx of contexts) {
                try { await withTimeout(ctx.close(), CLOSE_TIMEOUT_MS); }
                catch { entry.broken = true; }
              }
            } finally {
              entry.inFlight = Math.max(0, entry.inFlight - 1);
              stats.activeLeases = Math.max(0, stats.activeLeases - 1);
              if (entry.broken && entry.inFlight === 0) retireEntry(key, entry, 'broken');
              else if (entry.uses >= MAX_USES && entry.inFlight === 0) retireEntry(key, entry, 'recycle');
              else scheduleIdle(key, entry);
            }
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    stats.hits++;
    stats.lastHitAt = new Date().toISOString();
    return lease;
  }

  async function wrappedLaunch(options, ...rest) {
    if (!isPoolable(options)) return origLaunch.call(this, options, ...rest);
    const effectiveOpts = normalizeProbeOptions(options, existsFn);
    if (effectiveOpts !== options) stats.rewrittenPaths++;
    try {
      const lease = await acquireWarmBrowser(this, effectiveOpts);
      if (lease) return lease;
    } catch {
      // Fall back transparently to cold launch
    }
    stats.coldFallbacks++;
    return origLaunch.call(this, effectiveOpts, ...rest);
  }
  wrappedLaunch.__vfWarmProbeVersion = VERSION;
  wrappedLaunch.__vfOrigLaunch = origLaunch;
  proto.launch = wrappedLaunch;
  if (Object.hasOwn(def, 'launch')) {
    def.launch = wrappedLaunch.bind(def);
    def.launch.__vfWarmProbeVersion = VERSION;
    def.launch.__vfOrigLaunch = origDefLaunch;
  }

  const handle = {
    version: VERSION,
    stats,
    uninstall() {
      proto.launch = origProtoLaunch;
      if (Object.hasOwn(def, 'launch')) def.launch = origDefLaunch;
      for (const [k, e] of [...pools.entries()]) retireEntry(k, e, 'uninstall');
    },
  };
  globalThis.__vfWarmChromePool = handle;
  return handle;
}

module.exports = {
  install,
  VERSION,
  IDLE_MS,
  MATCH_HOME,
  isPoolable,
  normalizeProbeOptions,
  WRAPPER_CHROMIUM_PATH,
  DIRECT_CHROMIUM_PATH,
};
