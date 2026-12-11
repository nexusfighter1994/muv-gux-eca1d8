'use strict';
// vf-custom: alignment-collapse-guard (2026-12-09, owner: "Kannst du das reparieren, sowas darf eigentlich nie passieren").
//
// When the voiceover transcript cannot be matched to the script, the app falls back to its interpolation (minified vWn):
// every chunk that WAS matched becomes a fixed time anchor and the chunks between two anchors share the gap in proportion
// to their text length. One wrong match (a late chunk matched to an early spot in the audio) breaks that: every later
// anchor that is not after the previous one is pushed to "previous + 0.01 s", so from there on each chunk gets ~0.1 s of
// audio for 300-500 characters of text. 08.12.2026: four videos (c1a47b80 86/221 chunks, a4155d1b 85/227, cec33343
// 138/220, 757b3d1a 48/64) were cut like that although the voiceover was fine; the near-empty clips then failed speech-to-
// text ("audio_too_short") or rendered silent, and the videos could never finish.
//
// The guard wraps the interpolation:
//   1. keep only anchors that rise in time with the chunk order (longest rising sequence) and sit near where their text
//      share says they should be (within maxAnchorDrift of the whole voiceover), and spread the gaps again by text length;
//   2. if any chunk is still far shorter than its text share (< minShare of the expected length), use the app's own
//      proportional timing over the whole voiceover (minified gWn) instead.
// Chunks it re-timed get the warning "timing_repaired_vf". Knob: /data/runtime/vf-alignment-guard.json {"enabled":false}.
const fs = require('node:fs');

const VERSION = 'alignment-collapse-guard-v1b';
const KNOB = '/data/runtime/vf-alignment-guard.json';
const DEFAULTS = Object.freeze({ enabled: true, minShare: 0.3, maxAnchorDrift: 0.25, minExpectedSec: 1.5 });
const stats = { version: VERSION, calls: 0, untouched: 0, repaired: 0, proportional: 0, lastAt: null, lastDetail: null, errors: 0 };

function readKnob(read = path => fs.readFileSync(path, 'utf8')) {
  let raw = null;
  try { raw = JSON.parse(read(KNOB)); } catch { raw = null; }
  const out = { ...DEFAULTS };
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled;
  for (const [k, lo, hi] of [['minShare', 0.05, 0.9], ['maxAnchorDrift', 0.02, 1], ['minExpectedSec', 0.2, 30]]) {
    const v = Number(raw?.[k]);
    if (Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  return out;
}

const weightOf = text => Math.max(String(text || '').replace(/\s+/g, '').length, 1);

function sortedChunks(scriptChunks) {
  return (Array.isArray(scriptChunks) ? scriptChunks : [])
    .map(g => ({ chunk_number: Number(g?.chunk_number ?? g?.chunkNumber), script_chunk: g?.script_chunk ?? g?.scriptChunk }))
    .filter(g => g.script_chunk && Number.isFinite(g.chunk_number))
    .sort((a, b) => a.chunk_number - b.chunk_number);
}

// Chunks whose duration is far below their share of the voiceover by text length.
function collapsedChunks(items, chunks, durationSec, { minShare, minExpectedSec }) {
  const weights = chunks.map(c => weightOf(c.script_chunk));
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const byNumber = new Map(items.map(it => [Number(it.chunk_number), it]));
  const out = [];
  chunks.forEach((c, i) => {
    const it = byNumber.get(c.chunk_number);
    if (!it) return;
    const expected = durationSec * weights[i] / total;
    const got = Number(it.end_time) - Number(it.start_time);
    if (expected >= minExpectedSec && !(got >= expected * minShare)) out.push(c.chunk_number);
  });
  return out;
}

// Longest subsequence of anchors (already in chunk order) with strictly rising times.
function risingAnchors(anchors) {
  const n = anchors.length;
  if (n === 0) return [];
  const len = new Array(n).fill(1), prev = new Array(n).fill(-1);
  let best = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (anchors[j].time < anchors[i].time && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
    }
    if (len[i] > len[best]) best = i;
  }
  const out = [];
  for (let i = best; i >= 0; i = prev[i]) out.push(anchors[i]);
  return out.reverse();
}

function retime(items, chunks, durationSec, cfg) {
  const { maxAnchorDrift } = cfg;
  const weights = chunks.map(c => weightOf(c.script_chunk));
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const cum = [0];
  for (const w of weights) cum.push(cum[cum.length - 1] + w);
  const byNumber = new Map(items.map(it => [Number(it.chunk_number), it]));
  // anchors = chunks matched in the transcript (no "timing_interpolated"), at their start time
  const candidates = [];
  chunks.forEach((c, i) => {
    const it = byNumber.get(c.chunk_number);
    if (!it || i === 0 || (it.warnings || []).includes('timing_interpolated')) return;
    const time = Number(it.start_time);
    if (!Number.isFinite(time) || time <= 0 || time >= durationSec) return;
    const expected = durationSec * cum[i] / total;
    if (Math.abs(time - expected) > maxAnchorDrift * durationSec) return; // far from its text share: a wrong match
    candidates.push({ index: i, time });
  });
  let anchors = [{ index: 0, time: 0 }, ...risingAnchors(candidates), { index: chunks.length, time: durationSec }];
  const spread = list => {
    const out = new Array(chunks.length);
    for (let a = 0; a < list.length - 1; a += 1) {
      const from = list[a], to = list[a + 1];
      const span = cum[to.index] - cum[from.index] || 1;
      for (let i = from.index; i < to.index; i += 1) out[i] = from.time + (to.time - from.time) * (cum[i] - cum[from.index]) / span;
    }
    return out;
  };
  let starts = spread(anchors);
  // v1b: a chunk can still be squeezed between two plausible anchors (one sits too early). Drop the anchors at the
  // squeezed chunk and right after it and spread that region again; repeat. Keeps the good anchors everywhere else.
  for (let round = 0; round < 25; round += 1) {
    const squeezed = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const expected = durationSec * weights[i] / total, end = i + 1 < chunks.length ? starts[i + 1] : durationSec;
      if (expected >= cfg.minExpectedSec && !(end - starts[i] >= expected * cfg.minShare)) squeezed.push(i);
    }
    if (squeezed.length === 0) break;
    const drop = new Set(squeezed.flatMap(i => [i, i + 1]));
    const kept = anchors.filter(a => a.index === 0 || a.index === chunks.length || !drop.has(a.index));
    if (kept.length === anchors.length) break;
    anchors = kept;
    starts = spread(anchors);
  }
  return chunks.map((c, i) => {
    const old = byNumber.get(c.chunk_number) || {};
    const start = starts[i], end = i + 1 < chunks.length ? starts[i + 1] : durationSec;
    const moved = Math.abs(Number(old.start_time) - start) > 0.05 || Math.abs(Number(old.end_time) - end) > 0.05;
    const warnings = [...(old.warnings || [])];
    if (moved && !warnings.includes('timing_repaired_vf')) warnings.push('timing_repaired_vf');
    return { ...old, chunk_number: c.chunk_number, start_time: start, end_time: end, warnings };
  });
}

// interpolate = the app's interpolation (vWn), proportional = the app's whole-voiceover proportional timing (gWn)
function wrapInterpolate(interpolate, proportional, { knob = readKnob, log = (...a) => console.warn(...a) } = {}) {
  if (typeof interpolate !== 'function') throw new TypeError('interpolate must be a function');
  if (interpolate.__vfAlignGuard === VERSION) return interpolate;
  if (interpolate.__vfAlignGuard && typeof interpolate.original === 'function') interpolate = interpolate.original;
  function wrapped(args) {
    const result = Reflect.apply(interpolate, this, arguments);
    try {
      const cfg = knob();
      if (!cfg.enabled || !Array.isArray(result) || result.length === 0) return result;
      stats.calls += 1;
      const chunks = sortedChunks(args?.scriptChunks);
      const end = result.reduce((m, it) => Math.max(m, Number(it.end_time) || 0), 0);
      const durationSec = Number(args?.durationSeconds) > 0 ? Number(args.durationSeconds) : end;
      if (chunks.length === 0 || !(durationSec > 0)) return result;
      const before = collapsedChunks(result, chunks, durationSec, cfg);
      if (before.length === 0) { stats.untouched += 1; return result; }
      const repaired = retime(result, chunks, durationSec, cfg);
      const after = collapsedChunks(repaired, chunks, durationSec, cfg);
      stats.lastAt = new Date().toISOString();
      if (after.length === 0) {
        stats.repaired += 1;
        stats.lastDetail = { mode: 'anchors', collapsedBefore: before.length, chunks: chunks.length };
        log(`[alignment-guard] ${before.length}/${chunks.length} chunk(s) had collapsed timing; re-timed between rising anchors`);
        return repaired;
      }
      if (typeof proportional === 'function') {
        const prop = proportional({ scriptChunks: args.scriptChunks, durationSeconds: durationSec, language: args.language ?? null });
        if (Array.isArray(prop) && prop.length === result.length) {
          stats.proportional += 1;
          stats.lastDetail = { mode: 'proportional', collapsedBefore: before.length, stillCollapsed: after.length, chunks: chunks.length };
          log(`[alignment-guard] ${before.length}/${chunks.length} chunk(s) had collapsed timing; using proportional timing over the whole voiceover`);
          return prop.map(it => ({ ...it, warnings: [...(it.warnings || []), 'timing_interpolated', 'timing_repaired_vf'] }));
        }
      }
      stats.repaired += 1;
      stats.lastDetail = { mode: 'anchors-partial', collapsedBefore: before.length, stillCollapsed: after.length, chunks: chunks.length };
      return repaired;
    } catch (e) {
      stats.errors += 1;
      stats.lastDetail = { error: String(e?.message || e).slice(0, 160) };
      return result;
    }
  }
  wrapped.__vfAlignGuard = VERSION;
  wrapped.original = interpolate;
  wrapped.stats = stats;
  return wrapped;
}

// v1b: the same check on the app's normal aligner (minified cZe). 04.-08.12.: three finished videos had one chunk cut to
// 0.1-0.4 s and the next one to double length although alignment "succeeded" (no interpolation warning) - visuals and
// subtitles of that chunk sat ~20-25 s off. Only top-level calls are guarded (the interpolation calls the aligner with
// throwIfUnmatched:false for a partial result, which must stay untouched).
const alignStats = { calls: 0, untouched: 0, repaired: 0, lastAt: null, lastDetail: null, errors: 0 };
function wrapAlign(align, { knob = readKnob, log = (...a) => console.warn(...a) } = {}) {
  if (typeof align !== 'function') throw new TypeError('align must be a function');
  if (align.__vfAlignGuard === VERSION) return align;
  if (align.__vfAlignGuard && typeof align.original === 'function') align = align.original;
  function wrapped(args) {
    const result = Reflect.apply(align, this, arguments);
    try {
      if (args?.throwIfUnmatched === false || !Array.isArray(result) || result.length === 0) return result;
      const cfg = knob();
      if (!cfg.enabled) return result;
      alignStats.calls += 1;
      const chunks = sortedChunks(args?.scriptChunks);
      if (chunks.length !== result.length) { alignStats.untouched += 1; return result; }
      const wordsEnd = (Array.isArray(args?.words) ? args.words : []).reduce((m, w) => Math.max(m, Number(w?.end) || 0), 0);
      const durationSec = Math.max(Number(args?.durationSeconds) || 0, wordsEnd, result.reduce((m, it) => Math.max(m, Number(it.end_time) || 0), 0));
      if (!(durationSec > 0)) return result;
      const before = collapsedChunks(result, chunks, durationSec, cfg);
      if (before.length === 0) { alignStats.untouched += 1; return result; }
      const repaired = retime(result, chunks, durationSec, cfg);
      const after = collapsedChunks(repaired, chunks, durationSec, cfg);
      alignStats.lastAt = new Date().toISOString();
      alignStats.lastDetail = { collapsedBefore: before.length, stillCollapsed: after.length, chunks: chunks.length, numbers: before.slice(0, 20) };
      if (after.length >= before.length) return result;
      alignStats.repaired += 1;
      log(`[alignment-guard] aligner: ${before.length}/${chunks.length} chunk(s) squeezed (${before.slice(0, 10).join(', ')}); re-timed locally`);
      return repaired;
    } catch (e) {
      alignStats.errors += 1;
      alignStats.lastDetail = { error: String(e?.message || e).slice(0, 160) };
      return result;
    }
  }
  wrapped.__vfAlignGuard = VERSION;
  wrapped.original = align;
  wrapped.stats = alignStats;
  return wrapped;
}

module.exports = { VERSION, DEFAULTS, wrapInterpolate, wrapAlign, collapsedChunks, retime, risingAnchors, readKnob, stats, alignStats, weightOf };
