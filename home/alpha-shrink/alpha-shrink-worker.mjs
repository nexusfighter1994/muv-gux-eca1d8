// Wrapper around the pinned Home motion worker (2026-12-01).
//
//   node alpha-shrink-worker.mjs <motion-offload folder of the graphics release> <runtime.json>
//
// Why: an alpha animation is rendered to ProRes 4444 and may be at most 128 MB (MAX_OUTPUT in the pinned
// alpha-worker.mjs). hyperframes encodes with prores_ks defaults (16-bit alpha, no size target), so about 7 % of the
// results are larger. Those were rendered completely on this PC and then thrown away ("artifact size"); the server
// rendered them again. Measured 30.11./01.12.2026: 73 of 143 failed Home renders in 23 h.
//
// What this does: it runs the pinned code unchanged (worker.mjs / alpha-worker.mjs are imported from the release,
// renderPinned still checks every pinned file). Only when the finished result.mov is over the limit it is encoded
// once more, to the same format (ProRes 4444, ap4h, yuva444p10le, 24 fps, time base 1/12288) with 8-bit alpha and a
// bit budget that fits. Results under the limit are not touched. If the smaller encode fails or is still too large,
// the file stays as it was and the pinned size check refuses it exactly as before.
//
// Switch: runtime/alpha-shrink.json next to the Home worker ({"enabled": true, "targetMb": 116}); missing or
// "enabled": false = this wrapper only passes the work through. Log: runtime/alpha-shrink.jsonl.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import {pathToFileURL, fileURLToPath} from 'node:url';

export const VERSION = 'alpha-shrink-v1';
const MACROBLOCKS_1080 = (1920 / 16) * (1088 / 16);            // 8160
// Floor 200: measured on the Home PC 01.12.2026 with two real results at 200 bits per macroblock, the picture as seen
// kept SSIM 0.9957-0.9981 (PSNR 44.7-49.4 dB); 330 gave 0.9971-0.9981. A 15-s clip (the Home limit) needs 331.
export const MIN_BITS = 200, MAX_BITS = 2400, MAX_PASSES = 3;

// Bits per macroblock so that the colour data of all frames stays within the byte budget.
export function fitBitsPerMb(budgetBytes, frames) {
  if (!(budgetBytes > 0) || !(frames > 0)) return MIN_BITS;
  return Math.max(MIN_BITS, Math.min(MAX_BITS, Math.floor(budgetBytes * 8 / (frames * MACROBLOCKS_1080))));
}

export function shrinkArgs({input, output, bitsPerMb, threads = 3}) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', String(threads), '-i', input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-r', '24', '-c:v', 'prores_ks', '-profile:v', '4444', '-vendor', 'apl0',
    '-pix_fmt', 'yuva444p10le', '-alpha_bits', '8', '-bits_per_mb', String(bitsPerMb),
    '-video_track_timescale', '12288', '-threads', String(threads), output];
}

export function runFfmpeg(ffmpeg, args, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = cp.spawn(ffmpeg, args, {windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']});
    let diagnostic = '';
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, {once: true});
    child.stderr.on('data', b => { if (diagnostic.length < 2000) diagnostic += b; });
    child.on('error', error => { signal?.removeEventListener('abort', abort); reject(error); });
    child.on('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(signal.reason ?? Error('shrink cancelled'));
      if (code !== 0) return reject(Error('shrink encode failed: ' + diagnostic.trim().slice(0, 300)));
      resolve();
    });
  });
}

// Re-encodes `file` in place when it is over limitBytes. Returns what happened; never leaves a half-written file.
export async function shrinkIfOversized(file, {ffmpeg, limitBytes, targetBytes, frames, signal, run = runFfmpeg, fsImpl = fs, now = Date.now}) {
  const before = (await fsImpl.stat(file)).size;
  if (before <= limitBytes) return {changed: false, before};
  const started = now();
  const temp = file + '.shrink.mov';
  const passes = [];
  let budget = targetBytes;
  try {
    for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
      const bitsPerMb = fitBitsPerMb(budget, frames);
      await run(ffmpeg, shrinkArgs({input: file, output: temp, bitsPerMb}), signal);
      const size = (await fsImpl.stat(temp)).size;
      passes.push({bitsPerMb, size});
      if (size > 0 && size <= limitBytes) {
        await fsImpl.rename(temp, file);
        return {changed: true, before, after: size, passes, ms: now() - started};
      }
      if (bitsPerMb <= MIN_BITS) break;
      // The alpha plane is coded without loss and is not part of the bit budget: take the measured overshoot off.
      budget = Math.max(1, Math.floor(budget - (size - targetBytes) * 1.15));
      if (fitBitsPerMb(budget, frames) >= bitsPerMb) budget = Math.floor(bitsPerMb * frames * MACROBLOCKS_1080 / 8 * 0.7);
    }
    return {changed: false, before, passes, ms: now() - started, reason: 'still over the limit'};
  } finally {
    await fsImpl.rm(temp, {force: true}).catch(() => {});
  }
}

// Priority of an animation render on the Home PC. The pinned entry point lowers every render to below normal, so
// in busy phases the scenes and trims (normal priority) took the CPU first and Home animations waited (render p50 up
// to 245 s). Owner 01.12.2026: "noch mehr Prioritaet auf Animationen". Switch file runtime/motion-render-priority.json
// {"animation": "normal"} keeps renders at the Home worker's normal priority; missing file or any other value = below
// normal as before. Read for every job.
export async function renderPriority(file) {
  try {
    const knob = JSON.parse(await fs.readFile(file, 'utf8'));
    return knob && knob.animation === 'normal' ? 'normal' : 'below_normal';
  } catch { return 'below_normal'; }
}

export async function readKnob(file) {
  try {
    const knob = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!knob || knob.enabled !== true) return {enabled: false};
    const targetMb = Number.isFinite(knob.targetMb) && knob.targetMb >= 32 && knob.targetMb <= 124 ? knob.targetMb : 116;
    return {enabled: true, targetMb};
  } catch { return {enabled: false}; }
}

async function main() {
  const [motionDir, runtimeJson] = process.argv.slice(2);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const runtimeDir = process.env.VF_ALPHA_SHRINK_RUNTIME ?? path.join(here, '..', 'runtime');
  const chunks = [];
  let size = 0;
  for await (const b of process.stdin) { size += b.length; if (size > 48 * 1024 * 1024) throw Error('body size'); chunks.push(b); }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const config = JSON.parse(await fs.readFile(runtimeJson, 'utf8'));
  const worker = await import(pathToFileURL(path.join(motionDir, 'worker.mjs')));
  const alpha = await import(pathToFileURL(path.join(motionDir, 'alpha-worker.mjs')));
  // Same as the pinned entry point: renders run below normal priority, their children inherit it.
  if (payload.operation !== 'native-scenes-cpu-v1' && await renderPriority(path.join(runtimeDir, 'motion-render-priority.json')) !== 'normal') {
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep normal */ }
  }
  const knob = payload.kind === alpha.KIND ? await readKnob(path.join(runtimeDir, 'alpha-shrink.json')) : {enabled: false};
  let result;
  if (knob.enabled) {
    const log = async entry => {
      try { await fs.appendFile(path.join(runtimeDir, 'alpha-shrink.jsonl'), JSON.stringify({at: new Date().toISOString(), id: payload.id, version: VERSION, ...entry}) + '\n'); }
      catch { /* the log is not worth a failed render */ }
    };
    const renderNative = async (options, pinned) => {
      const value = await alpha.renderPinned(options, pinned);
      try {
        const outcome = await shrinkIfOversized(options.targetPath, {ffmpeg: pinned.ffmpeg, limitBytes: alpha.MAX_OUTPUT,
          targetBytes: knob.targetMb * 1024 * 1024, frames: Math.ceil(payload.duration * 24), signal: options.signal});
        if (outcome.changed || outcome.reason) await log({frames: Math.ceil(payload.duration * 24), ...outcome});
      } catch (error) {
        await log({error: String(error?.message ?? error).slice(0, 300)});        // the pinned size check decides
      }
      return value;
    };
    result = await alpha.execute(payload, config, {renderNative});
  } else {
    result = await (payload.kind === alpha.KIND ? alpha.execute : worker.execute)(payload, config);
  }
  process.stdout.write(JSON.stringify(result));
}

if (typeof import.meta.url === 'string' && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(String(error?.message ?? error).slice(0, 2000)); process.exitCode = 1; });
}
