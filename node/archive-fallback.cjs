'use strict';
// archive-fallback-v1 (2026-12-16). Owner: "Ich würds archiv andersrum einbauen also fallback nachdem youtube nix fand"
// / "Ich meinte natürlich broll vid (yt) dann storyblocks dann archiv" / "Und nach archiv die normale fallback kette"
// / "Geht das nicht hot? Vor allem müssen wir dann beobachten ob wir beim archiv auch mal fündig werden".
//
// Order for a b_roll_video segment:
//   1. the normal YouTube/ClipVault search with all its rounds (archive OFF),
//   2. Storyblocks: not available yet (Storyblocks lets no new apps sign in, VidForge's own sign-in details are not
//      published) - the slot stays empty until it can connect,
//   3. the bundle's built-in Destockd archive (FedFlix / National Archives public-domain films and newsreels),
//   4. the normal fallback chain (web picture, ...), reached with the ORIGINAL "No suitable b-roll video found" error.
//
// How: the b-roll renderer takes its search from deps.searchAndAnalyze (bundle: `u.searchAndAnalyze||EU`). The renderer
// lookup (cache map + lookup function) is wrapped so the b_roll_video renderer gets a deps.searchAndAnalyze that first
// runs the bundle search with experimentalDestockd false. Only when that ends with NoVideoFoundError it runs the bundle
// search once more with experimentalDestockd true while YouTube searches and the follow-up query writer are stubbed out,
// library reuse is off and the per-chunk query cache is bypassed: so only the query writer (now also writing 0-2 English
// archive descriptions) and the bundle's own Destockd round run. A Destockd pick is returned exactly as the bundle returns
// it in its archive-first mode.
// Knob /data/runtime/vf-archive-fallback.json {"enabled": true} (read at most every 5 s; missing file = enabled).
// Stats: globalThis.__vfArchiveFallback.stats and /data/runtime/vf-archive-fallback-stats.json (hourly buckets, written
// at most once a minute) so the 2-hour round can see whether the archive ever finds something.
const fs = require('node:fs');
const englishQuery = require('./english-query.cjs');   // english-query-v1: deps for the YouTube run (owner 16.12.: "1")

const VERSION = 'archive-fallback-v1';
const TYPE = 'b_roll_video';
const KNOB = '/data/runtime/vf-archive-fallback.json';
const STATS_FILE = '/data/runtime/vf-archive-fallback-stats.json';
const DEFAULTS = Object.freeze({ enabled: true });
const NO_VIDEO = /^No suitable b-roll video found/;
const DEADLINE = /deadline had passed/;
const MARK = '__vfArchiveFallback';

function newStats() {
  return { since: new Date().toISOString(), calls: 0, searches: 0, tried: 0, found: 0, empty: 0, deadline: 0, errors: 0, lastError: null, lastFound: null, hours: {} };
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

function isNoVideo(err, NoVideo) {
  if (!err || !NO_VIDEO.test(String(err.message || ''))) return false;
  if (typeof NoVideo === 'function' && err instanceof NoVideo) return true;
  return err.name === 'NoVideoFoundError' || err.constructor?.name === 'NoVideoFoundError';
}

function isStop(err) {
  // pause, cancel and abort must keep their own meaning (the renderer stops instead of drawing a fallback)
  return !!err && (err.pauseRun === true || err.name === 'AbortError' || err.code === 'ABORT_ERR'
    || /pause|abort|cancel/i.test(String(err.name || '')));
}

function bump(stats, key) {
  stats[key] = (stats[key] || 0) + 1;
  const hour = new Date().toISOString().slice(0, 13);
  const bucket = stats.hours[hour] || (stats.hours[hour] = { tried: 0, found: 0, empty: 0, deadline: 0, errors: 0 });
  bucket[key] = (bucket[key] || 0) + 1;
  const keys = Object.keys(stats.hours).sort();
  while (keys.length > 72) delete stats.hours[keys.shift()];
}

function makeWriter(stats, file = STATS_FILE, now = Date.now) {
  let last = 0;
  let timer = null;
  function write() {
    last = now();
    const body = JSON.stringify({ version: VERSION, at: new Date(last).toISOString(), ...stats });
    fs.writeFile(file + '.tmp', body, (err) => { if (!err) fs.rename(file + '.tmp', file, () => {}); });
  }
  return function flush() {
    if (timer) return;
    const wait = Math.max(0, 60000 - (now() - last));
    if (wait === 0) return write();
    timer = setTimeout(() => { timer = null; write(); }, wait);
    if (typeof timer.unref === 'function') timer.unref();
  };
}

function defaultLog(level, obj, msg) {
  try { console[level === 'warn' ? 'warn' : 'log'](`[vf-custom] ${msg} ${JSON.stringify(obj)}`); } catch {}
}

// native: { search(args), noVideo() -> NoVideoFoundError class, knob(), stats, flush(), log(level, obj, msg) }
function createSearch(native) {
  const { search, noVideo = () => null, knob, stats, flush = () => {}, log = defaultLog } = native;
  return async function archiveAwareSearch(args) {
    const a = args && typeof args === 'object' ? args : {};
    const deps = a.deps && typeof a.deps === 'object' ? a.deps : {};
    stats.searches = (stats.searches || 0) + 1;
    if (a.candidateMode) return search(a);
    const extra = typeof native.firstRunDeps === 'function' ? native.firstRunDeps(a, deps) || {} : {};
    if (!knob().enabled) return search(Object.keys(extra).length ? { ...a, deps: { ...deps, ...extra } } : a);
    let first;
    try {
      return await search({ ...a, deps: { ...deps, experimentalDestockd: false, ...extra } });
    } catch (err) {
      first = err;
    }
    if (!isNoVideo(first, noVideo()) || DEADLINE.test(String(first.message)) || !knob().enabled) throw first;
    bump(stats, 'tried');
    const started = Date.now();
    const where = { jobId: a.jobId ?? null, segmentId: a.segment?.id ?? null };
    try {
      const pick = await search({
        ...a,
        deps: {
          ...deps,
          experimentalDestockd: true,
          chunkSearchTerms: null,
          brollFootageReuse: false,
          footageSearchWarnings: null,
          // the bundle's YouTube helper wants {items} (multi-query mode also the echoed queries)
          searchYoutube: async (q) => ({ items: [], ...(Array.isArray(q?.queries) ? { queries: q.queries } : {}) }),
          ytQueryFallback: async () => ({ queries: [] }),
        },
      });
      bump(stats, 'found');
      stats.lastFound = { at: new Date().toISOString(), ...where, videoUrl: pick?.videoUrl ?? null, ms: Date.now() - started };
      log('info', { ...where, videoUrl: pick?.videoUrl ?? null, ms: Date.now() - started }, 'archive fallback: Destockd clip used after YouTube found nothing');
      flush();
      return pick;
    } catch (err) {
      if (isStop(err)) { flush(); throw err; }
      if (isNoVideo(err, noVideo())) bump(stats, DEADLINE.test(String(err.message)) ? 'deadline' : 'empty');
      else {
        bump(stats, 'errors');
        stats.lastError = String(err?.message || err).slice(0, 240);
        log('warn', { ...where, error: stats.lastError }, 'archive fallback: archive search failed');
      }
      flush();
      throw first;
    }
  };
}

function wrapRenderer(render, native) {
  if (typeof render !== 'function' || render[MARK]) return render;
  const archiveSearch = createSearch(native);
  const wrapped = async function (args) {
    const a = args && typeof args === 'object' ? args : {};
    const deps = a.deps && typeof a.deps === 'object' ? a.deps : {};
    native.stats.calls = (native.stats.calls || 0) + 1;
    if (deps.searchAndAnalyze) return render.call(this, args);   // archive off: the search passes straight through
    return render.call(this, { ...a, deps: { ...deps, searchAndAnalyze: archiveSearch } });
  };
  Object.defineProperty(wrapped, MARK, { value: VERSION });
  Object.defineProperty(wrapped, '__vfOriginal', { value: render });
  return wrapped;
}

function wrapLookup(lookup, native) {
  if (typeof lookup !== 'function' || lookup[MARK]) return lookup;
  const wrapped = async function (type, opts) {
    const fn = await lookup.call(this, type, opts);
    if (type !== TYPE || typeof fn !== 'function' || fn[MARK] || opts?.renderers?.[type]) return fn;
    const w = wrapRenderer(fn, native);
    try {
      const cache = native.cache?.();
      if (cache && cache.get(type) === fn) cache.set(type, w);
    } catch {}
    return w;
  };
  Object.defineProperty(wrapped, MARK, { value: VERSION });
  return wrapped;
}

function shared(g = globalThis) {
  const prev = g.__vfArchiveFallback;
  const stats = prev?.stats || newStats();
  const state = { version: VERSION, stats, knobFile: KNOB, statsFile: STATS_FILE };
  g.__vfArchiveFallback = state;
  return state;
}

function nativeFrom({ search, noVideo, cache, knob, log, writer, fallbackWriter } = {}, g = globalThis) {
  const state = shared(g);
  return {
    firstRunDeps: typeof writer === 'function' ? englishQuery.fromNative({ writer, fallbackWriter }, g) : null,
    search,
    noVideo: typeof noVideo === 'function' ? noVideo : () => null,
    cache,
    knob: knob || makeKnob(),
    stats: state.stats,
    flush: makeWriter(state.stats),
    log: log || defaultLog,
  };
}

// Live install without restart: cache = the renderer map, search = the bundle search, NoVideo = its error class.
// rewrap: replace an older wrapper (keeps the shared counters) after a module update.
function hotInstall(cache, search, NoVideo, { rewrap = false, writer = null, fallbackWriter = null } = {}) {
  if (!cache || typeof cache.get !== 'function') return 'no renderer cache';
  const current = cache.get(TYPE);
  if (typeof current !== 'function') return 'b_roll_video renderer not resolved yet';
  if (current[MARK] && !rewrap) return 'already wrapped';
  const base = current[MARK] ? current.__vfOriginal : current;
  if (typeof base !== 'function') return 'original renderer missing';
  cache.set(TYPE, wrapRenderer(base, nativeFrom({ search, noVideo: () => NoVideo, cache: () => cache, writer, fallbackWriter })));
  return current[MARK] ? 'rewrapped' : 'wrapped';
}

module.exports = { VERSION, TYPE, KNOB, STATS_FILE, newStats, makeKnob, isNoVideo, isStop, createSearch, wrapRenderer, wrapLookup, nativeFrom, hotInstall, makeWriter };
