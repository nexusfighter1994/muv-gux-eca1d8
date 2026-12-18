'use strict';
// vf-custom:home-gop-run-v1 (2026-12-18, owner: "Ja mach, beobachte dann obs was bringt").
// The stock GOP splice (Nst) re-encodes only the GOPs an overlay / fx bake touches and stream-copies the rest,
// but it demands byte-identical SPS/PPS between the base chunk and every re-encoded run. Base chunks come from
// the Home PC NVENC encoder, the runs were encoded by the local libx264, so the splice always failed and every
// overlay pass re-encoded and shipped the whole chunk (7 % of Home jobs, 61 % of the Home upload).
// This wrapper sends exactly those run encodes to the Home GPU encoder through the existing GPU-only CLI
// (pc_node_media_cli.py, recipe chunk-fx / chunk-layers). An NVENC run has the same extradata as an NVENC base
// (measured: same sha256 for QP 18 and QP 20). All stock checks stay: extradata equality, untouched packets,
// decode across the joins. When the Home GPU cannot do a run, the run FAILS (exit 1) so the stock code falls
// back to the whole-chunk re-encode at once, instead of wasting a libx264 run that cannot match.
// Runs whose source part is not a known NVENC stream (libx264 base chunks) stay native and untouched.
// Live knob /data/runtime/vf-home-gop-run.json (read every 5 s; {"enabled":false} = pass everything through).
// The splice itself is switched by /data/runtime/vf-gop-preflight.off (present = the splice is attempted).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const VERSION = 'home-gop-run-v1';
const KNOB = '/data/runtime/vf-home-gop-run.json';
const CLI_PATH = '/app/engines/fflow/src/core/pc_node_media_cli.py';
const POLICY = 'nvenc-high-qp14-v1';
const RUN_OUT_RE = /\/gop-splice-[A-Za-z0-9_-]{1,40}\/run\d{3}\.mp4$/;
const PART_RE = /\/gop-splice-[A-Za-z0-9_-]{1,40}\/part\d{3}\.mp4$/;
// sha256 of ffprobe -show_data extradata text, the same two headers node/gop-preflight.cjs knows.
const NVENC_EXTRADATA = new Set([
  '6067155f98a2971aa6f088111b4f6b8d1f48f5b1ec6de406b138980a5f7bd4f3',
  '9900c6e19d3b8497370b3231f70a1bb3c1207f29f8ff1ec0071119fd924f3946',
]);
const PRESETS = new Set(['veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']);
const COLOR_FLAGS = new Set(['-color_range', '-colorspace', '-color_primaries', '-color_trc']);
const DEFAULTS = Object.freeze({ enabled: true, maxConcurrent: 6, cliTimeoutMs: 300000, waitMs: 20000 });
// What BEs() appends for a run, from -c:v on (preset is free, checked separately).
const RUN_ENCODE = ['-c:v', 'libx264', '-crf', '18', '-preset', null, '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr',
  '-r', '24/1', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-flags', '+cgop',
  '-video_track_timescale', '12288', '-movflags', 'faststart'];

function readKnob(file = KNOB) {
  const out = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.enabled === false) out.enabled = false;
    if (Number.isInteger(raw?.maxConcurrent) && raw.maxConcurrent >= 1 && raw.maxConcurrent <= 12) out.maxConcurrent = raw.maxConcurrent;
    if (Number.isInteger(raw?.cliTimeoutMs) && raw.cliTimeoutMs >= 30000 && raw.cliTimeoutMs <= 600000) out.cliTimeoutMs = raw.cliTimeoutMs;
    if (Number.isInteger(raw?.waitMs) && raw.waitMs >= 0 && raw.waitMs <= 120000) out.waitMs = raw.waitMs;
  } catch { /* defaults */ }
  return out;
}

// Returns { part, argv } for a stock splice run command, or null. argv is the same command in the exact
// closed chunk-fx / chunk-layers recipe shape (whole-chunk encode tail) that the CLI and the Home worker
// already accept: "-movflags faststart [+ colour tags]" becomes "-movflags +negative_cts_offsets -c:a copy".
// Nothing else changes. A part has no audio, so "-c:a copy" selects nothing.
function parseRun(args) {
  if (!Array.isArray(args) || args.length < 12 || args.length > 300) return null;
  if (args[0] !== '-y' || args[1] !== '-hide_banner' || args[2] !== '-loglevel' || args[3] !== 'error') return null;
  const rest = [];
  for (let i = 4; i < args.length; i++) {
    const tok = args[i];
    if (typeof tok !== 'string' || !tok.length || /[\0\r\n]/.test(tok)) return null;
    if ((tok === '-threads' || tok === '-filter_threads' || tok === '-filter_complex_threads')
        && i + 1 < args.length && /^(?:[1-9]|[1-9][0-9])$/.test(String(args[i + 1]))) { i += 1; continue; }
    rest.push(tok);
  }
  const out = rest[rest.length - 1];
  if (!RUN_OUT_RE.test(out)) return null;
  if (rest[0] !== '-i' || !PART_RE.test(rest[1]) || path.dirname(rest[1]) !== path.dirname(out)) return null;
  const at = rest.indexOf('-c:v');
  if (at < 6 || rest.indexOf('-c:v', at + 1) !== -1) return null;
  if (rest[at - 4] !== '-map' || rest[at - 3] !== '[v]' || rest[at - 2] !== '-map' || rest[at - 1] !== '0:a?') return null;
  for (let i = 0; i < RUN_ENCODE.length; i++) {
    const want = RUN_ENCODE[i], got = rest[at + i];
    if (want === null ? !PRESETS.has(got) : got !== want) return null;
  }
  const seen = new Set();
  let pos = at + RUN_ENCODE.length;
  while (pos < rest.length - 1) {
    const flag = rest[pos], value = rest[pos + 1];
    if (!COLOR_FLAGS.has(flag) || seen.has(flag) || pos + 1 >= rest.length - 1 || !/^[a-z0-9]{1,20}$/.test(value)) return null;
    seen.add(flag);
    pos += 2;
  }
  if (pos !== rest.length - 1) return null;
  const argv = [...rest.slice(0, at + RUN_ENCODE.length - 2), '-movflags', '+negative_cts_offsets', '-c:a', 'copy', out];
  return { part: rest[1], argv };
}

function isNvencProbe(stdout) {
  try {
    const streams = JSON.parse(stdout).streams;
    const videos = Array.isArray(streams) ? streams.filter(s => s?.codec_type === 'video') : [];
    const v = videos[0];
    if (videos.length !== 1 || v.codec_name !== 'h264' || typeof v.extradata !== 'string' || !v.extradata) return false;
    return NVENC_EXTRADATA.has(crypto.createHash('sha256').update(v.extradata).digest('hex'));
  } catch { return false; }
}

class RunChild extends EventEmitter {
  constructor(file, args, opts, baseSpawn, parsed, getCfg, stats) {
    super();
    this.pid = undefined;
    this.stdin = null;
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this.stdio = [null, this.stdout, this.stderr];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.connected = false;
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this._activeChild = null;
    this._closed = false;
    this._aborted = false;
    this._killSig = null;
    this._holds = false;
    this._stats = stats;
    this._run(file, args, opts, baseSpawn, parsed, getCfg).catch(() => this._fail('internal_error'));
  }

  kill(signal = 'SIGTERM') {
    this.killed = true;
    this._aborted = true;
    this._killSig = signal;
    if (this._activeChild) {
      try { return this._activeChild.kill(signal); } catch { return false; }
    }
    return true;
  }

  _release() {
    if (this._holds) { this._holds = false; this._stats.active = Math.max(0, this._stats.active - 1); }
  }

  _finish(code, signal) {
    if (this._closed) return;
    this._closed = true;
    this._release();
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdout.push(null);
    this.stderr.push(null);
    setImmediate(() => this.emit('close', code, signal));
  }

  _abortedNow() {
    if (!this._aborted) return false;
    this._stats.aborted++;
    this._finish(null, this._killSig || 'SIGTERM');
    return true;
  }

  // The source part is an NVENC stream and the Home GPU did not deliver: a libx264 run cannot match it.
  _fail(reason) {
    if (this._abortedNow()) return;
    const stats = this._stats;
    stats.failed++;
    stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
    this.stderr.push(`vf-home-gop-run: Home GPU run not available (${reason}); the whole chunk is re-encoded instead\n`);
    this._finish(1, null);
  }

  _native(file, args, opts, baseSpawn) {
    if (this._abortedNow()) return;
    this._stats.native++;
    this._release();
    const native = baseSpawn(file, args, opts);
    this._activeChild = native;
    native.on('spawn', () => { this.pid = native.pid; this.emit('spawn'); });
    native.stdout?.on('data', d => this.stdout.push(d));
    native.stderr?.on('data', d => this.stderr.push(d));
    native.on('error', err => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this._finish(null, 'SIGKILL');
    });
    native.on('close', (code, sig) => this._finish(code, sig));
    if (this._aborted) {
      try { native.kill(this._killSig || 'SIGTERM'); } catch {}
    }
  }

  _collect(child, timeoutMs) {
    return new Promise(resolve => {
      let out = '', done = false;
      const end = code => { if (!done) { done = true; clearTimeout(timer); this._activeChild = null; resolve({ code, out }); } };
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
      timer.unref?.();
      this._activeChild = child;
      child.stdout?.on('data', chunk => { if (out.length < 4 * 1024 * 1024) out += chunk.toString('utf8'); });
      child.stderr?.on('data', () => {});
      child.on('error', () => end(null));
      child.on('close', code => end(code));
      if (this._aborted) { try { child.kill(this._killSig || 'SIGTERM'); } catch {} }
    });
  }

  async _run(file, args, opts, baseSpawn, parsed, getCfg) {
    const stats = this._stats;
    const t0 = Date.now();
    const probe = await this._collect(baseSpawn('ffprobe', ['-v', 'error', '-show_streams', '-show_data', '-of', 'json', parsed.part],
      { stdio: ['ignore', 'pipe', 'pipe'] }), 30000);
    if (this._abortedNow()) return;
    if (probe.code !== 0 || !isNvencProbe(probe.out)) return this._native(file, args, opts, baseSpawn);
    stats.attempted++;
    const hc = globalThis.__vfHomeCapabilities;
    if (!(hc?.ready === true && (Date.now() - (hc.checkedAt || 0)) < 45000)) return this._fail('home_not_ready');
    const cfg = getCfg();
    const waitUntil = Date.now() + cfg.waitMs;
    while (stats.active >= cfg.maxConcurrent) {
      if (Date.now() >= waitUntil) { stats.skippedBusy++; return this._fail('busy'); }
      await new Promise(resolve => setTimeout(resolve, 250));
      if (this._abortedNow()) return;
    }
    stats.active++;
    this._holds = true;
    const request = { argv: parsed.argv, options: { timeoutMs: Math.min(cfg.cliTimeoutMs, 600000) } };
    const b64 = Buffer.from(JSON.stringify(request)).toString('base64');
    const cli = await this._collect(baseSpawn('python', ['-B', CLI_PATH, b64], { stdio: ['ignore', 'pipe', 'pipe'] }), cfg.cliTimeoutMs);
    if (this._abortedNow()) return;
    let result = null;
    if (cli.code === 0 && cli.out.trim()) {
      try { result = JSON.parse(cli.out.trim().split('\n').pop()); } catch { result = null; }
    }
    if (result?.offloaded === true && result.metadata?.verified === true
        && result.metadata.lane === 'gpu' && result.metadata.gpuPolicy === POLICY) {
      const ms = Date.now() - t0;
      stats.gpu++;
      stats.avgGpuMs = Math.round(stats.avgGpuMs + (ms - stats.avgGpuMs) / Math.min(stats.gpu, 100));
      stats.lastGpuAt = new Date().toISOString();
      return this._finish(0, null);
    }
    return this._fail(result?.metadata?.reason || (cli.code === 0 ? 'not_offloaded' : `cli_exit_${cli.code}`));
  }
}

function install({ knobFile = KNOB } = {}) {
  if (globalThis.__vfHomeGopRun?.version === VERSION) return globalThis.__vfHomeGopRun;
  const stats = { version: VERSION, since: new Date().toISOString(), seen: 0, attempted: 0, gpu: 0, failed: 0, native: 0,
    aborted: 0, skippedBusy: 0, active: 0, avgGpuMs: 0, lastGpuAt: null, reasons: {} };
  let cfgAt = -Infinity, cfg = { ...DEFAULTS };
  const getCfg = () => {
    const now = Date.now();
    if (now - cfgAt >= 5000) { cfgAt = now; cfg = readKnob(knobFile); }
    return cfg;
  };
  const baseSpawn = childProcess.spawn;
  const wrapped = function spawn(file, args, opts) {
    try {
      const base = typeof file === 'string' ? path.basename(file).replace(/\.exe$/i, '') : '';
      if (base === 'ffmpeg' && Array.isArray(args)) {
        const stdio = opts?.stdio;
        if (Array.isArray(stdio) && stdio[0] === 'ignore' && stdio[1] === 'pipe' && stdio[2] === 'pipe' && getCfg().enabled) {
          const parsed = parseRun(args);
          if (parsed) {
            stats.seen++;
            return new RunChild(file, args, opts, baseSpawn, parsed, getCfg, stats);
          }
        }
      }
    } catch { /* fall through to baseSpawn */ }
    return baseSpawn.call(this, file, args, opts);
  };
  wrapped.__vfSpawnProxy = baseSpawn.__vfSpawnProxy;
  wrapped.original = baseSpawn.original || baseSpawn;
  wrapped.__vfHomeGopRunBase = baseSpawn;
  if (baseSpawn.__vfHomeGpuCutsBase) wrapped.__vfHomeGpuCutsBase = baseSpawn.__vfHomeGpuCutsBase;
  childProcess.spawn = wrapped;
  require('node:module').syncBuiltinESMExports();
  const api = {
    version: VERSION,
    stats,
    uninstall() {
      if (childProcess.spawn !== wrapped) return false;
      childProcess.spawn = baseSpawn;
      require('node:module').syncBuiltinESMExports();
      delete globalThis.__vfHomeGopRun;
      return true;
    },
  };
  globalThis.__vfHomeGopRun = api;
  return api;
}

module.exports = { install, parseRun, isNvencProbe, readKnob, KNOB, DEFAULTS, VERSION };
