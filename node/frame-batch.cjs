'use strict';
// One decode pass per clip for the b-roll check pictures (2026-11-30).
//
// The app reads still pictures from candidate clips with one ffmpeg seek per picture:
//  - vision frames (Lx): one process per timestamp, each decodes from the keyframe before its timestamp. With one
//    keyframe at the start of the clip, three pictures decode 1.5x the clip; measured 0.6-2.6 CPU-s per process.
//  - contact sheets (mKe): nine seeks into the same file (9 inputs), then nine JPEG cells and a second ffmpeg that
//    stacks them (two JPEG generations).
// Here the clip is opened once at the earliest timestamp and decoded once; every picture is taken from that one
// stream at the same timestamp as before. The sheet is stacked in the same process (the stock app's own
// single-process layout, one JPEG generation). The callers fall back to the old path whenever this fails.
// One pass decodes everything between the first and the last timestamp, so it only pays for short spans: a long
// video with many keyframes is cheaper with one seek per picture. Longer spans therefore go the old way.
const VERSION = 'frame-batch-v1';

const fix3 = value => Number(value).toFixed(3);
// Same clean-up as the app: not a number or below zero counts as 0.
function cleanStamp(value) { const d = Number(value); return Number.isFinite(d) && d >= 0 ? d : 0; }
function offsets(stamps) {
  const rounded = stamps.map(stamp => Number(fix3(cleanStamp(stamp))));
  const base = rounded.length > 0 ? Math.min(...rounded) : 0;
  return { base, deltas: rounded.map(t => Number((t - base).toFixed(3))) };
}

// One input, one JPEG per timestamp. outputOptions = what the single-picture command puts after "-frames:v 1".
function visionArgs(source, stamps, outputs, outputOptions) {
  if (stamps.length !== outputs.length || stamps.length === 0) throw new Error('stamps and outputs must have the same length');
  const { base, deltas } = offsets(stamps);
  const args = ['-ss', fix3(base), '-i', source];
  deltas.forEach((delta, k) => {
    args.push('-map', '0:v:0');
    if (delta > 0) args.push('-ss', fix3(delta));
    args.push('-frames:v', '1', ...outputOptions, '-threads', '1', outputs[k]);
  });
  return args;
}

// One input, nine cells picked from the one decoded stream, stacked in the same run.
function sheetArgs(source, stamps, { cellWidth, cellHeight, layout, tail = [], output }) {
  if (stamps.length === 0) throw new Error('no timestamps');
  const { base, deltas } = offsets(stamps);
  const cell = `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease,pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
  const n = deltas.length;
  const parts = [`[0:v]split=${n}${deltas.map((_, k) => `[pick${k}]`).join('')}`];
  deltas.forEach((delta, k) => {
    parts.push(`[pick${k}]${delta > 0 ? `trim=start=${fix3(delta)},` : ''}trim=end_frame=1,setpts=PTS-STARTPTS,${cell}[cell${k}]`);
  });
  parts.push(`${deltas.map((_, k) => `[cell${k}]`).join('')}xstack=inputs=${n}:layout=${layout}:fill=black[sheet]`);
  return ['-ss', fix3(base), '-i', source, '-filter_complex', parts.join(';'), '-map', '[sheet]', '-frames:v', '1', '-q:v', '4', ...tail, output];
}

function span(stamps) { const { deltas } = offsets(stamps); return deltas.length > 0 ? Math.max(...deltas) : 0; }

function fileHasData(fs, file) { try { return fs.statSync(file).size > 0; } catch (error) { return false; } }

// Returns one entry per timestamp, in the same order: { timestampSec, dataUrl } or null where no picture came out.
// Throws when ffmpeg itself fails; the caller then uses the old path.
async function visionFrames({ source, stamps, outputOptions, run, fs, id }) {
  const list = stamps.map(cleanStamp);
  const outputs = list.map((_, k) => source.replace(/\.mp4$/i, '') + `.frame-${id}-${k}.jpg`);
  try {
    await run(visionArgs(source, list, outputs, outputOptions));
    const frames = [];
    for (let k = 0; k < list.length; k += 1) {
      if (!fileHasData(fs, outputs[k])) { frames.push(null); continue; }
      const data = await fs.promises.readFile(outputs[k]);
      frames.push(data.length > 0 ? { timestampSec: list[k], dataUrl: `data:image/jpeg;base64,${data.toString('base64')}` } : null);
    }
    return frames;
  } finally {
    for (const file of outputs) { try { fs.rmSync(file, { force: true }); } catch (error) { /* leftover picture: harmless */ } }
  }
}

// Returns the sheet JPEG as a Buffer, or null when no sheet came out.
async function contactSheet({ source, stamps, cellWidth, cellHeight, layout, tail, run, fs, dir, path }) {
  const output = path.join(dir, 'contact-sheet.jpg');
  try {
    fs.mkdirSync(dir, { recursive: true });
    await run(sheetArgs(source, stamps, { cellWidth, cellHeight, layout, tail, output }));
    const data = await fs.promises.readFile(output);
    return data.length > 0 ? data : null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { /* the tmp clean-up removes it */ }
  }
}

function createGate(limit) {
  let active = 0; const queue = [];
  const stats = { waits: 0 };
  const acquire = () => active < limit ? (active += 1, Promise.resolve()) : new Promise(resolve => { stats.waits += 1; queue.push(resolve); });
  const release = () => { const next = queue.shift(); if (next) next(); else active -= 1; };
  return { acquire, release, stats, active: () => active, queued: () => queue.length };
}

// Wraps the app's vision-frame function. stock(source, stamps, options) is called for everything this cannot do.
function wrapVision(stock, { run, scaleFilter, tail, fs, uuid, missingCode, state, maxSpanSec = 20 }) {
  const stats = state.stats;
  return async function visionFramesSinglePass(source, stamps, options) {
    const list = Array.isArray(stamps) ? stamps : [];
    if (!state.enabled.vision || list.length < 2 || typeof source !== 'string' || !/\.mp4$/i.test(source)) return stock.apply(this, arguments);
    if (span(list) > maxSpanSec) { stats.visionLong += 1; return stock.apply(this, arguments); }
    const maxEdge = options && options.maxEdge !== undefined ? options.maxEdge : 640;
    let frames;
    try {
      frames = await visionFrames({ source, stamps: list, outputOptions: ['-vf', scaleFilter(maxEdge), '-q:v', '4', ...tail], run, fs, id: uuid() });
      state.visionFailStreak = 0;
    } catch (error) {
      stats.visionFallback += 1; state.visionFailStreak += 1; state.lastError = String((error && error.message) || error).slice(0, 300);
      if (state.visionFailStreak >= 10) { state.enabled.vision = false; state.disabledBy = 'vision: 10 failures in a row'; }
      return stock.apply(this, arguments);
    }
    const got = frames.filter(Boolean).length;
    if (got === 0) { stats.visionEmpty += 1; return stock.apply(this, arguments); }
    stats.visionFrames += got;
    if (got === list.length) { stats.visionSingle += 1; return frames; }
    // Some timestamps gave no picture (past the end of the clip): the app's own per-picture path handles those.
    stats.visionPartial += 1;
    const out = [];
    for (let k = 0; k < list.length; k += 1) {
      if (frames[k]) { out.push(frames[k]); continue; }
      try {
        const single = await stock.call(this, source, [list[k]], options);
        if (Array.isArray(single)) out.push(...single);
      } catch (error) { if (!error || error.code !== missingCode) throw error; }
    }
    return out;
  };
}

// Wraps the app's contact-sheet function (as installed, with its own gate and per-picture path as fall-back).
function wrapSheet(previous, { run, times, cellWidth, cellHeight, layout, tail, fs, os, path, uuid, gate, state, maxSpanSec = 45 }) {
  const stats = state.stats;
  return async function contactSheetSinglePass(source, durationSec, options) {
    if (!state.enabled.sheet || (options && Object.keys(options).length > 0) || typeof source !== 'string') return previous.apply(this, arguments);
    let stamps;
    try { stamps = times(durationSec); } catch (error) { return previous.apply(this, arguments); }
    if (!Array.isArray(stamps) || stamps.length === 0 || span(stamps) > maxSpanSec) { stats.sheetLong += 1; return previous.apply(this, arguments); }
    let data = null;
    await gate.acquire();
    try {
      data = await contactSheet({ source, stamps, cellWidth: cellWidth(), cellHeight: cellHeight(), layout: layout(), tail, run, fs, path,
        dir: path.join(os.tmpdir(), 'vidforge-contact-sheets', uuid()) });
      if (data) {
        state.sheetFailStreak = 0; stats.sheetSingle += 1;
        const cells = stamps.map((timestampSec, k) => ({ index: k + 1, timestampSec, usable: true, placeholder: false }));
        return { dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`, width: cellWidth() * 3, height: cellHeight() * 3,
          cellWidth: cellWidth(), cellHeight: cellHeight(), columns: 3, rows: 3, usableCount: cells.length, cells };
      }
    } catch (error) {
      state.lastError = String((error && error.message) || error).slice(0, 300);
    } finally { gate.release(); }
    stats.sheetFallback += 1; state.sheetFailStreak += 1;
    if (state.sheetFailStreak >= 10) { state.enabled.sheet = false; state.disabledBy = 'sheet: 10 failures in a row'; }
    return previous.apply(this, arguments);
  };
}

function createState() {
  return { version: VERSION, enabled: { vision: true, sheet: true }, visionFailStreak: 0, sheetFailStreak: 0, lastError: null, disabledBy: null,
    stats: { visionSingle: 0, visionPartial: 0, visionEmpty: 0, visionFallback: 0, visionFrames: 0, visionLong: 0, sheetSingle: 0, sheetFallback: 0, sheetLong: 0 } };
}

module.exports = { VERSION, cleanStamp, offsets, span, visionArgs, sheetArgs, visionFrames, contactSheet, createGate, wrapVision, wrapSheet, createState };
