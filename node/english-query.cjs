'use strict';
// english-query-v1 (2026-12-16). Owner chose "1" = "Suchregel ändern: pro Segment immer auch ein allgemeiner englischer
// Suchbegriff" after the measurement of 16.12.: in the Korean/Japanese corporate-history channels 81-96 % of b-roll
// segments searched YouTube with native-language queries only, and those segments ended "too weak" 2-3x more often
// (사라진 사옥 79 % vs 26 %, 社章の記憶 57 % vs 28 %, 鋼と岩盤の記録 31 % vs 5 %). A weak segment costs ~11 clip trims
// and 11.6 ffmpeg-minutes and still becomes a picture (since 13Z 150 h vs 126 h for all kept segments).
//
// Rule: when ALL footage queries of a segment are written in a non-Latin script (kana, CJK, hangul, cyrillic, arabic,
// thai), the bundle's own query writer is asked once more with language "English" (its prompt then says "default to
// English") and its first English query replaces the LAST native query. So the segment keeps 2 native + 1 English
// query (same number of YouTube searches as before). Applies to the per-chunk query cache, the per-segment query writer
// and the follow-up writer of the second round, only in the YouTube run (archive-fallback.cjs passes these deps).
// Knob /data/runtime/vf-english-query.json {"enabled": true} (read at most every 5 s). Stats in globalThis.__vfEnglishQuery
// and /data/runtime/vf-english-query-stats.json (hourly, written at most once a minute).
const fs = require('node:fs');

const VERSION = 'english-query-v1';
const KNOB = '/data/runtime/vf-english-query.json';
const STATS_FILE = '/data/runtime/vf-english-query-stats.json';
const NON_LATIN = /[Ѐ-ӿ؀-ۿ฀-๿぀-ヿ㐀-鿿가-힯]/;

function newStats() {
  return { since: new Date().toISOString(), checked: 0, added: 0, noEnglish: 0, errors: 0, lastAdded: null, hours: {} };
}

function makeKnob(file = KNOB, now = Date.now) {
  let cache = null;
  let at = 0;
  return function knob() {
    const t = now();
    if (cache && t - at < 5000) return cache;
    let value = { enabled: true };
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') value = { ...value, ...raw };
    } catch {}
    cache = value;
    at = t;
    return value;
  };
}

function allNative(queries) {
  return Array.isArray(queries) && queries.length > 0 && queries.every((q) => typeof q === 'string' && NON_LATIN.test(q));
}

function isEnglishJob(language) {
  return /^(en|eng|english)([-_ ].*)?$/i.test(String(language ?? '').trim());
}

function bump(stats, key) {
  stats[key] = (stats[key] || 0) + 1;
  const hour = new Date().toISOString().slice(0, 13);
  const b = stats.hours[hour] || (stats.hours[hour] = { checked: 0, added: 0, noEnglish: 0, errors: 0 });
  b[key] = (b[key] || 0) + 1;
  const keys = Object.keys(stats.hours).sort();
  while (keys.length > 72) delete stats.hours[keys.shift()];
}

function makeWriter(stats, file = STATS_FILE, now = Date.now) {
  let last = 0;
  let timer = null;
  function write() {
    last = now();
    fs.writeFile(file + '.tmp', JSON.stringify({ version: VERSION, at: new Date(last).toISOString(), ...stats }), (err) => {
      if (!err) fs.rename(file + '.tmp', file, () => {});
    });
  }
  return function flush() {
    if (timer) return;
    const wait = Math.max(0, 60000 - (now() - last));
    if (wait === 0) return write();
    timer = setTimeout(() => { timer = null; write(); }, wait);
    if (typeof timer.unref === 'function') timer.unref();
  };
}

// result: {queries, ...} from a writer or the chunk cache; args: the writer arguments; ask(argsEnglish) -> {queries}
async function ensure(result, args, ask, ctx) {
  const { knob, stats, flush = () => {} } = ctx;
  if (!result || !knob().enabled || isEnglishJob(args?.language) || !allNative(result.queries)) return result;
  bump(stats, 'checked');
  try {
    const en = await ask({ ...args, language: 'English', destockd: false });
    const q = (Array.isArray(en?.queries) ? en.queries : []).find((x) => typeof x === 'string' && x.trim() && !NON_LATIN.test(x));
    if (!q) { bump(stats, 'noEnglish'); flush(); return result; }
    const queries = [...result.queries];
    queries[queries.length - 1] = q.trim().slice(0, 240);
    bump(stats, 'added');
    stats.lastAdded = { at: new Date().toISOString(), jobId: args?.jobId ?? null, native: result.queries[result.queries.length - 1], english: queries[queries.length - 1] };
    flush();
    return { ...result, queries };
  } catch {
    bump(stats, 'errors');
    flush();
    return result;
  }
}

// Deps overrides for the YouTube run of the bundle search (args = the search arguments, deps = their deps).
// writer / fallbackWriter = the bundle's per-segment and follow-up query writers (used when deps has none).
function makeFirstRunDeps({ writer, fallbackWriter, knob = makeKnob(), stats, flush } = {}) {
  const ctx = { knob, stats, flush };
  return function firstRunDeps(args, deps) {
    if (!knob().enabled) return {};
    const jobId = args?.jobId ?? null;
    const out = {};
    const w = deps.ytQueryWriter || writer;
    const fw = deps.ytQueryFallback || fallbackWriter;
    const cst = deps.chunkSearchTerms;
    if (typeof w === 'function') out.ytQueryWriter = async (a) => ensure(await w(a), a, w, ctx);
    if (typeof fw === 'function') out.ytQueryFallback = async (a) => ensure(await fw(a), a, fw, ctx);
    if (cst && typeof cst.footageQueries === 'function' && typeof w === 'function') {
      out.chunkSearchTerms = {
        stats: cst.stats,
        footageQueries: async (a) => {
          const r = await cst.footageQueries(a);
          return r ? ensure(r, { ...a, jobId }, w, ctx) : r;
        },
      };
    }
    return out;
  };
}

function shared(g = globalThis) {
  const prev = g.__vfEnglishQuery;
  const stats = prev?.stats || newStats();
  g.__vfEnglishQuery = { version: VERSION, stats, knobFile: KNOB, statsFile: STATS_FILE };
  return stats;
}

function fromNative({ writer, fallbackWriter } = {}, g = globalThis) {
  const stats = shared(g);
  return makeFirstRunDeps({ writer, fallbackWriter, stats, flush: makeWriter(stats) });
}

module.exports = { VERSION, KNOB, STATS_FILE, NON_LATIN, newStats, makeKnob, allNative, isEnglishJob, ensure, makeFirstRunDeps, fromNative };
