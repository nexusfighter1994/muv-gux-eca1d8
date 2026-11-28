'use strict';
// vf-custom:vf-ffmpeg-boost-v1 (2026-11-28): zero-restart VPS-local FFmpeg optimizer.
// Wraps globalThis.__vfSpawnProxy.spawn (BELOW home-gpu-cuts.cjs, which wraps childProcess.spawn),
// so home-gpu-cuts ALWAYS runs first with untouched argv and vf-ffmpeg-boost ONLY optimizes
// actually VPS-local ffmpeg spawns.
//
// Live 5s JSON knob: /data/runtime/vf-ffmpeg-boost.json ({"enabled":false} = instant disable).
// Strict fail-closed design: on any parse/regex mismatch or error, passes exact original args unchanged.
const fs = require('node:fs');
const path = require('node:path');

const KNOB = '/data/runtime/vf-ffmpeg-boost.json';
const VALID_PRESETS = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium']);
const DEFAULTS = Object.freeze({
  enabled: true,
  replaceLoudnorm: false,
  musicBedThreads: 2,
  musicBedFilterThreads: 4,
  musicMuxThreads: 4,
  transitionPreset: 'veryfast',
  transitionThreads: 2,
  segmentFallbackPreset: 'veryfast',
});

const CHUNK_CUT_RE = /\/(?:chunk-fx|chunk-layers)-\d+\.mp4$/;
const BED_OUT_RE = /\/music\/bed\.m4a(?:\.[^/]+\.m4a)?$/;
const MUSIC_MUX_OUT_RE = /\.music-[^/]+\.mp4$/;
const TRANSITION_OUT_RE = /\/transition-work\/(?:[^/]+\/)?chunk-\d+\.mp4$/;
const SEGMENT_PART_OUT_RE = /\/segment_\d+\.part\.mp4$/;

const AMIX_RE = /amix=inputs=(\d+)/;
const CLIP_CHAIN_RE = /^\[(\d+):a\]atrim=start=(\d+(?:\.\d+)?):end=(\d+(?:\.\d+)?),([^;[\]]+),adelay=delays=(\d+):all=1\[c(\d+)\]$/;

function clampThreads(v, fallback) {
  return Number.isInteger(v) && v >= 1 && v <= 16 ? v : fallback;
}

function readKnob(file = KNOB) {
  const out = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (raw.enabled === false) out.enabled = false;
      if (raw.replaceLoudnorm === true) out.replaceLoudnorm = true;
      out.musicBedThreads = clampThreads(raw.musicBedThreads, out.musicBedThreads);
      out.musicBedFilterThreads = clampThreads(raw.musicBedFilterThreads, out.musicBedFilterThreads);
      out.musicMuxThreads = clampThreads(raw.musicMuxThreads, out.musicMuxThreads);
      if (typeof raw.transitionPreset === 'string' && VALID_PRESETS.has(raw.transitionPreset)) {
        out.transitionPreset = raw.transitionPreset;
      }
      out.transitionThreads = clampThreads(raw.transitionThreads, out.transitionThreads);
      if (typeof raw.segmentFallbackPreset === 'string' && VALID_PRESETS.has(raw.segmentFallbackPreset)) {
        out.segmentFallbackPreset = raw.segmentFallbackPreset;
      }
    }
  } catch { /* defaults */ }
  return out;
}

function isFfmpegBin(file) {
  if (typeof file !== 'string' || !file) return false;
  return path.basename(file).replace(/\.exe$/i, '') === 'ffmpeg';
}

function hasFlag(args, flag) {
  return args.indexOf(flag) !== -1;
}

function hasFlagValue(args, flag, value) {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

function lastInputEndIndex(args) {
  let end = 0;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '-i') end = i + 2;
  }
  return end;
}

function raiseOneThreads(arr, flag, targetInt, startIdx = 0) {
  if (!(Number.isInteger(targetInt) && targetInt > 1)) return false;
  let changed = false;
  const targetStr = String(targetInt);
  for (let i = startIdx; i < arr.length - 1; i++) {
    if (arr[i] === flag && arr[i + 1] === '1') {
      arr[i + 1] = targetStr;
      changed = true;
      i++;
    }
  }
  return changed;
}

function fmtSec(sec) {
  const s = sec.toFixed(6).replace(/\.?0+$/, '');
  return s === '' || s === '-0' ? '0' : s;
}

function rewriteMusicBedTwoLane(fc, n) {
  if (typeof fc !== 'string' || !Number.isInteger(n) || n < 4) return null;
  const stmts = fc.split(';');
  if (stmts.length !== n + 2) return null;

  const expectedLabels = Array.from({ length: n }, (_, i) => `[c${i}]`).join('');
  const expectedMix = `${expectedLabels}amix=inputs=${n}:normalize=0:duration=longest:dropout_transition=0[sum]`;
  if (stmts[n] !== expectedMix) return null;

  const tailStmt = stmts[n + 1];
  if (!tailStmt.startsWith('[sum]') || /\[(?:c\d+|lane\d+|g\d+)\]/.test(tailStmt)) return null;

  const clips = [];
  for (let p = 0; p < n; p++) {
    const m = CLIP_CHAIN_RE.exec(stmts[p]);
    if (!m) return null;
    if (Number(m[1]) !== p || Number(m[6]) !== p) return null;
    const inSec = Number(m[2]);
    const outSec = Number(m[3]);
    const middle = m[4];
    const delayMs = Number(m[5]);
    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || !(outSec > inSec)) return null;
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) return null;
    if (!middle || middle.includes('adelay=')) return null;

    const startSec = delayMs / 1000;
    const durSec = outSec - inSec;
    const endSec = startSec + durSec;
    clips.push({
      p,
      startSec,
      endSec,
      chainNoDelay: `[${p}:a]atrim=start=${m[2]}:end=${m[3]},${middle}[c${p}]`,
    });
  }

  const sorted = clips.slice().sort((a, b) => (a.startSec - b.startSec) || (a.endSec - b.endSec) || (a.p - b.p));
  const lanes = [[], []];
  const laneEnd = [0, 0];

  for (const clip of sorted) {
    const fit0 = laneEnd[0] <= clip.startSec + 1e-9;
    const fit1 = laneEnd[1] <= clip.startSec + 1e-9;
    if (!fit0 && !fit1) return null; // 3-way overlap -> fail-closed to original amix graph
    const chosen = (fit0 && fit1) ? (laneEnd[0] >= laneEnd[1] ? 0 : 1) : (fit0 ? 0 : 1);
    lanes[chosen].push(clip);
    laneEnd[chosen] = clip.endSec;
  }

  if (lanes[0].length + lanes[1].length !== n) return null;

  let gapIdx = 0;
  const gapDefs = [];
  function buildLane(laneClips, outLabel) {
    let cursor = 0;
    const pads = [];
    for (const clip of laneClips) {
      const gap = clip.startSec - cursor;
      if (gap >= 0.00005) {
        const gLabel = `g${gapIdx++}`;
        gapDefs.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmtSec(gap)}[${gLabel}]`);
        pads.push(`[${gLabel}]`);
      }
      pads.push(`[c${clip.p}]`);
      cursor = clip.endSec;
    }
    if (pads.length === 1) return `${pads[0]}anull[${outLabel}]`;
    return `${pads.join('')}concat=n=${pads.length}:v=0:a=1[${outLabel}]`;
  }

  const clipStmts = clips.map(c => c.chainNoDelay);
  if (lanes[1].length === 0) {
    const sumStmt = buildLane(lanes[0], 'sum');
    return [...clipStmts, ...gapDefs, sumStmt, tailStmt].join(';');
  }
  const lane0Stmt = buildLane(lanes[0], 'lane0');
  const lane1Stmt = buildLane(lanes[1], 'lane1');
  const mixStmt = '[lane0][lane1]amix=inputs=2:normalize=0:duration=longest:dropout_transition=0[sum]';
  return [...clipStmts, ...gapDefs, lane0Stmt, lane1Stmt, mixStmt, tailStmt].join(';');
}

function rewriteFfmpegArgs(args, cfg = DEFAULTS) {
  try {
    if (!Array.isArray(args) || args.length < 4) return { args, kind: 'passThrough', twoLane: false };
    const outPath = args[args.length - 1];
    if (typeof outPath !== 'string' || !outPath) return { args, kind: 'passThrough', twoLane: false };

    // Explicit defense-in-depth: never touch chunk-fx or chunk-layers (owned by home-gpu-cuts / VPS fallback).
    if (CHUNK_CUT_RE.test(outPath)) return { args, kind: 'passThrough', twoLane: false };

    // (1) Music Bed (bed.m4a with /data/music-library/ + amix=inputs=N, N >= 4)
    if (BED_OUT_RE.test(outPath) && args.some(a => typeof a === 'string' && a.includes('/data/music-library/'))) {
      const fcIdx = args.indexOf('-filter_complex');
      if (fcIdx >= 0 && fcIdx + 1 < args.length && typeof args[fcIdx + 1] === 'string') {
        const fc = args[fcIdx + 1];
        const am = AMIX_RE.exec(fc);
        const n = am ? Number(am[1]) : 0;
        if (Number.isInteger(n) && n >= 4) {
          const next = args.slice();
          const t1 = raiseOneThreads(next, '-threads', cfg.musicBedThreads, 0);
          const t2 = raiseOneThreads(next, '-filter_threads', cfg.musicBedFilterThreads, 0);
          const t3 = raiseOneThreads(next, '-filter_complex_threads', cfg.musicBedFilterThreads, 0);
          const twoLaneFc = rewriteMusicBedTwoLane(fc, n);
          if (twoLaneFc) {
            next[fcIdx + 1] = twoLaneFc;
            return { args: next, kind: 'musicBed', twoLane: true };
          }
          if (t1 || t2 || t3) {
            return { args: next, kind: 'musicBed', twoLane: false };
          }
        }
      }
      return { args, kind: 'passThrough', twoLane: false };
    }

    // (2) Final Music Mux (*.music-*.mp4 with -c:v copy)
    if (MUSIC_MUX_OUT_RE.test(outPath) && hasFlagValue(args, '-c:v', 'copy')) {
      const next = args.slice();
      const t1 = raiseOneThreads(next, '-threads', cfg.musicMuxThreads, 0);
      const t2 = raiseOneThreads(next, '-filter_threads', cfg.musicMuxThreads, 0);
      const t3 = raiseOneThreads(next, '-filter_complex_threads', cfg.musicMuxThreads, 0);
      if (t1 || t2 || t3) return { args: next, kind: 'musicMux', twoLane: false };
      return { args, kind: 'passThrough', twoLane: false };
    }

    // (3) Experimental Transitions Bake (/transition-work/.../chunk-*.mp4 with -preset medium)
    if (TRANSITION_OUT_RE.test(outPath) && hasFlagValue(args, '-c:v', 'libx264') && hasFlagValue(args, '-preset', 'medium')) {
      const next = args.slice();
      let changed = false;
      for (let i = 0; i < next.length - 1; i++) {
        if (next[i] === '-preset' && next[i + 1] === 'medium') {
          if (cfg.transitionPreset !== 'medium') {
            next[i + 1] = cfg.transitionPreset;
            changed = true;
          }
          break;
        }
      }
      const t1 = raiseOneThreads(next, '-filter_threads', cfg.transitionThreads, 0);
      const t2 = raiseOneThreads(next, '-filter_complex_threads', cfg.transitionThreads, 0);
      const outStart = lastInputEndIndex(next);
      const t3 = raiseOneThreads(next, '-threads', cfg.transitionThreads, outStart);
      if (changed || t1 || t2 || t3) return { args: next, kind: 'transitions', twoLane: false };
      return { args, kind: 'passThrough', twoLane: false };
    }

    // (4) VPS-local Segment Fallback (segment_*.part.mp4 with -c:v libx264 and NO -preset flag)
    if (SEGMENT_PART_OUT_RE.test(outPath) && hasFlagValue(args, '-c:v', 'libx264') && !hasFlag(args, '-preset')) {
      const next = args.slice();
      for (let i = 0; i < next.length - 1; i++) {
        if (next[i] === '-c:v' && next[i + 1] === 'libx264') {
          next.splice(i + 2, 0, '-preset', cfg.segmentFallbackPreset);
          return { args: next, kind: 'segmentFallback', twoLane: false };
        }
      }
    }

    return { args, kind: 'passThrough', twoLane: false };
  } catch {
    return { args, kind: 'error', twoLane: false };
  }
}

function install({ knobFile = KNOB, targetProxy = null, now = Date.now } = {}) {
  const isGlobal = !targetProxy;
  if (isGlobal && globalThis.__vfFfmpegBoost?.version === 'vf-ffmpeg-boost-v1') {
    return globalThis.__vfFfmpegBoost;
  }
  const proxy = targetProxy || globalThis.__vfSpawnProxy;
  if (!proxy || typeof proxy.spawn !== 'function') {
    throw new Error('vf-ffmpeg-boost: globalThis.__vfSpawnProxy.spawn not available');
  }
  const stats = {
    version: 'vf-ffmpeg-boost-v1',
    since: new Date().toISOString(),
    musicBed: 0,
    musicBed2Lane: 0,
    musicMux: 0,
    transitions: 0,
    segmentFallback: 0,
    passThrough: 0,
    errors: 0,
    lastError: null,
  };
  let cfgAt = -Infinity;
  let cfg = { ...DEFAULTS };
  const getCfg = () => {
    const t = now();
    if (t - cfgAt >= 5000) {
      cfgAt = t;
      cfg = readKnob(knobFile);
    }
    return cfg;
  };

  const origSpawn = proxy.spawn;
  const wrapped = function vfFfmpegBoostSpawn(file, args, options) {
    try {
      if (isFfmpegBin(file) && Array.isArray(args)) {
        const c = getCfg();
        if (c.enabled) {
          const res = rewriteFfmpegArgs(args, c);
          if (res.kind === 'musicBed') {
            stats.musicBed++;
            if (res.twoLane) stats.musicBed2Lane++;
            return origSpawn.call(this, file, res.args, options);
          }
          if (res.kind === 'musicMux') {
            stats.musicMux++;
            return origSpawn.call(this, file, res.args, options);
          }
          if (res.kind === 'transitions') {
            stats.transitions++;
            return origSpawn.call(this, file, res.args, options);
          }
          if (res.kind === 'segmentFallback') {
            stats.segmentFallback++;
            return origSpawn.call(this, file, res.args, options);
          }
          if (res.kind === 'error') {
            stats.errors++;
            return origSpawn.call(this, file, args, options);
          }
        }
        stats.passThrough++;
      }
    } catch (err) {
      stats.errors++;
      stats.lastError = String(err?.message || err);
    }
    return origSpawn.call(this, file, args, options);
  };
  wrapped.__vfFfmpegBoostOrig = origSpawn;
  proxy.spawn = wrapped;

  const api = {
    version: 'vf-ffmpeg-boost-v1',
    stats,
    getConfig: () => getCfg(),
    uninstall() {
      if (proxy.spawn === wrapped) {
        proxy.spawn = origSpawn;
      }
      if (isGlobal && globalThis.__vfFfmpegBoost === api) {
        delete globalThis.__vfFfmpegBoost;
      }
      return true;
    },
  };
  if (isGlobal) globalThis.__vfFfmpegBoost = api;
  return api;
}

module.exports = {
  install,
  readKnob,
  rewriteFfmpegArgs,
  rewriteMusicBedTwoLane,
  KNOB,
  DEFAULTS,
};
