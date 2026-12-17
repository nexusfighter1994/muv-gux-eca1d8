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
//
// archive-fallback-v2 (2026-12-17): the owner connected his Storyblocks account ("hab nun nen storyblocks account") and
// then said "Nun scheissen wir auf Archiv" (archive knob enabled: false). Step 2 is filled now: after YouTube found
// nothing, the bundle's own Storyblocks pick (Wyo in 2026.12.08.13: stock-footage queries, Storyblocks search, picker,
// licensed download of at most 2 items) runs once for the segment; its pick is returned exactly as the bundle returns it
// in its Storyblocks-first mode, so the renderer's Storyblocks download handling applies. Nothing found, a skip or an
// error = the ORIGINAL YouTube error goes on (archive if switched on, then the normal fallback chain).
// Knob keys: storyblocks (default false), storyblocksTimeoutMs (600000), storyblocksPauseMs (1800000).
// Skipped without a request: not connected / reconnect needed / the bundle's own Storyblocks limit wait / downloads in
// 24 h >= the daily cap from Settings -> Labs / our own pause after a limit or a timeout. The bundle's Storyblocks-first
// share is not used while the knob is on (deps.wantsStoryblocks -> false), so the order stays YouTube -> Storyblocks.
// A second search in the same render (a Storyblocks clip turned out unusable) does not search YouTube again.
const fs = require('node:fs');
const englishQuery = require('./english-query.cjs');   // english-query-v1: deps for the YouTube run (owner 16.12.: "1")

const VERSION = 'archive-fallback-v2';
const TYPE = 'b_roll_video';
const KNOB = '/data/runtime/vf-archive-fallback.json';
const STATS_FILE = '/data/runtime/vf-archive-fallback-stats.json';
const DEFAULTS = Object.freeze({ enabled: true, storyblocks: false, storyblocksTimeoutMs: 600000, storyblocksPauseMs: 1800000 });
const NO_VIDEO = /^No suitable b-roll video found/;
const DEADLINE = /deadline had passed/;
const MARK = '__vfArchiveFallback';
const CTX = '__vfArchiveCtx';

function newSbStats() {
  return { tried: 0, found: 0, empty: 0, skipped: 0, limited: 0, timeouts: 0, errors: 0, pauseUntil: 0, lastError: null, lastFound: null, lastSkip: null };
}

function newStats() {
  return { since: new Date().toISOString(), calls: 0, searches: 0, tried: 0, found: 0, empty: 0, deadline: 0, errors: 0, lastError: null, lastFound: null, hours: {}, storyblocks: newSbStats() };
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

// Storyblocks counters: stats.storyblocks[key] and the hourly bucket key "sb" + Key (sbTried, sbFound, ...)
function bumpSb(stats, key) {
  const sb = stats.storyblocks || (stats.storyblocks = newSbStats());
  sb[key] = (sb[key] || 0) + 1;
  const hour = new Date().toISOString().slice(0, 13);
  const bucket = stats.hours[hour] || (stats.hours[hour] = { tried: 0, found: 0, empty: 0, deadline: 0, errors: 0 });
  const name = 'sb' + key[0].toUpperCase() + key.slice(1);
  bucket[name] = (bucket[name] || 0) + 1;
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

function storyblocksReady(native) {
  return typeof native.storyblocks === 'function';
}

// One Storyblocks attempt for a segment YouTube could not fill. Returns the bundle's pick or null; throws only stop
// errors (pause / cancel / abort). ctx = { job, slug } of the renderer call.
async function tryStoryblocks(native, a, deps, ctx, k) {
  const { stats, flush = () => {}, log = defaultLog } = native;
  const sb = stats.storyblocks || (stats.storyblocks = newSbStats());
  const where = { jobId: a.jobId ?? null, segmentId: a.segment?.id ?? null };
  const now = Date.now();
  let skip = null;
  if (sb.pauseUntil && now < sb.pauseUntil) skip = 'paused after a Storyblocks limit or timeout';
  else if (typeof native.storyblocksStatus === 'function') {
    let st = null;
    try { st = native.storyblocksStatus(); } catch {}
    if (st && typeof st === 'object') {
      if (st.connected === false) skip = 'Storyblocks not connected';
      else if (st.needsReconnect) skip = 'Storyblocks needs a new sign-in';
      else if (st.waitingUntil && Date.parse(st.waitingUntil) > now) skip = 'Storyblocks limit wait';
      else if (Number.isFinite(Number(st.downloads24h)) && Number.isFinite(Number(st.dailyCap)) && Number(st.downloads24h) >= Number(st.dailyCap)) skip = 'Storyblocks daily cap reached';
    }
  }
  if (skip) {
    bumpSb(stats, 'skipped');
    sb.lastSkip = { at: new Date(now).toISOString(), reason: skip };
    flush();
    return null;
  }
  bumpSb(stats, 'tried');
  const timeoutMs = Number(k.storyblocksTimeoutMs) > 0 ? Number(k.storyblocksTimeoutMs) : DEFAULTS.storyblocksTimeoutMs;
  const pauseMs = Number(k.storyblocksPauseMs) > 0 ? Number(k.storyblocksPauseMs) : DEFAULTS.storyblocksPauseMs;
  let timer = null;
  try {
    const pick = await Promise.race([
      Promise.resolve().then(() => native.storyblocks({
        job: ctx.job, slug: ctx.slug, segment: a.segment, videoBrief: a.videoBrief, footageTopic: a.footageTopic ?? null,
        usedBrollUrls: Array.isArray(a.usedBrollUrls) ? a.usedBrollUrls : [], brollClaims: a.brollClaims ?? null, deps,
      })),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`Storyblocks took longer than ${Math.round(timeoutMs / 1000)} s`), { code: 'vf_storyblocks_timeout' })), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (pick && pick.videoUrl) {
      bumpSb(stats, 'found');
      sb.lastFound = { at: new Date().toISOString(), ...where, videoUrl: pick.videoUrl, ms: Date.now() - now };
      log('info', { ...where, videoUrl: pick.videoUrl, ms: Date.now() - now }, 'storyblocks fallback: Storyblocks clip used after YouTube found nothing');
      flush();
      return pick;
    }
    bumpSb(stats, 'empty');
    flush();
    return null;
  } catch (err) {
    if (isStop(err)) { flush(); throw err; }
    const text = `${err?.code || ''} ${err?.name || ''} ${err?.message || ''}`;
    if (err?.code === 'vf_storyblocks_timeout') { bumpSb(stats, 'timeouts'); sb.pauseUntil = Date.now() + pauseMs; }
    else if (/limit/i.test(text)) { bumpSb(stats, 'limited'); sb.pauseUntil = Date.now() + pauseMs; }
    else bumpSb(stats, 'errors');
    sb.lastError = String(err?.message || err).slice(0, 240);
    log('warn', { ...where, error: sb.lastError }, 'storyblocks fallback: Storyblocks step failed; continuing with the normal fallback chain');
    flush();
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// native: { search(args), noVideo() -> NoVideoFoundError class, knob(), stats, flush(), log(level, obj, msg),
//           storyblocks(args) -> pick|null (optional), storyblocksStatus() -> status (optional) }
function createSearch(native) {
  const { search, noVideo = () => null, knob, stats, flush = () => {}, log = defaultLog } = native;
  return async function archiveAwareSearch(args) {
    const a = args && typeof args === 'object' ? args : {};
    const deps = a.deps && typeof a.deps === 'object' ? a.deps : {};
    stats.searches = (stats.searches || 0) + 1;
    if (a.candidateMode) return search(a);
    const extra = typeof native.firstRunDeps === 'function' ? native.firstRunDeps(a, deps) || {} : {};
    const k = knob();
    const ctx = deps[CTX] && typeof deps[CTX] === 'object' ? deps[CTX] : null;
    const sbOn = !!(k.storyblocks && storyblocksReady(native) && ctx);
    if (!k.enabled && !sbOn) return search(Object.keys(extra).length ? { ...a, deps: { ...deps, ...extra } } : a);
    let first;
    if (ctx && ctx.youtubeError) {
      first = ctx.youtubeError;   // same render again (its Storyblocks clip was unusable): YouTube already found nothing
    } else {
      try {
        return await search({ ...a, deps: { ...deps, experimentalDestockd: false, ...extra } });
      } catch (err) {
        first = err;
      }
    }
    if (!isNoVideo(first, noVideo()) || DEADLINE.test(String(first.message))) throw first;
    if (ctx) ctx.youtubeError = first;
    if (sbOn && !ctx.storyblocksDone && knob().storyblocks) {
      ctx.storyblocksDone = true;
      const pick = await tryStoryblocks(native, a, deps, ctx, k);
      if (pick) return pick;
    }
    if (!knob().enabled || (ctx && ctx.archiveDone)) throw first;
    if (ctx) ctx.archiveDone = true;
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
    const ctx = { job: a.job ?? null, slug: a.slug ?? null, youtubeError: null, storyblocksDone: false, archiveDone: false };
    const add = { searchAndAnalyze: archiveSearch, [CTX]: ctx };
    // v2: our order is YouTube -> Storyblocks; the bundle's Storyblocks-first share must not run before YouTube
    if (storyblocksReady(native) && native.knob().storyblocks) add.wantsStoryblocks = () => false;
    return render.call(this, { ...a, deps: { ...deps, ...add } });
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
  if (!stats.storyblocks || typeof stats.storyblocks !== 'object') stats.storyblocks = newSbStats();   // counters of v1 carry over
  const state = { version: VERSION, stats, knobFile: KNOB, statsFile: STATS_FILE };
  g.__vfArchiveFallback = state;
  return state;
}

function nativeFrom({ search, noVideo, cache, knob, log, writer, fallbackWriter, storyblocks, storyblocksStatus } = {}, g = globalThis) {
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
    storyblocks: typeof storyblocks === 'function' ? storyblocks : null,
    storyblocksStatus: typeof storyblocksStatus === 'function' ? storyblocksStatus : null,
  };
}

// Live install without restart: cache = the renderer map, search = the bundle search, NoVideo = its error class.
// rewrap: replace an older wrapper (keeps the shared counters) after a module update.
function hotInstall(cache, search, NoVideo, { rewrap = false, writer = null, fallbackWriter = null, storyblocks = null, storyblocksStatus = null } = {}) {
  if (!cache || typeof cache.get !== 'function') return 'no renderer cache';
  const current = cache.get(TYPE);
  if (typeof current !== 'function') return 'b_roll_video renderer not resolved yet';
  if (current[MARK] && !rewrap) return 'already wrapped';
  const base = current[MARK] ? current.__vfOriginal : current;
  if (typeof base !== 'function') return 'original renderer missing';
  cache.set(TYPE, wrapRenderer(base, nativeFrom({ search, noVideo: () => NoVideo, cache: () => cache, writer, fallbackWriter, storyblocks, storyblocksStatus })));
  return current[MARK] ? 'rewrapped' : 'wrapped';
}

module.exports = { VERSION, TYPE, KNOB, STATS_FILE, CTX, newStats, newSbStats, makeKnob, isNoVideo, isStop, createSearch, tryStoryblocks, wrapRenderer, wrapLookup, nativeFrom, hotInstall, makeWriter };
