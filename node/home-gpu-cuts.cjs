'use strict';
// vf-custom:home-gpu-cuts-v1 (2026-11-27): offload chunk-fx (ZUn/vPs) and all chunk-layers (kXe/xQt+R3n/XMs)
// from overloaded VPS CPU to Home PC NVENC GPU (gpu_only_transport via pc_node_media_cli.py).
// Live knob /data/runtime/vf-home-gpu-cuts.json (read every 5 s; {"enabled":false} = instant disable).
// Falls back seamlessly to the exact original native ffmpeg command whenever Home GPU is busy, offline, or > transfer limit.
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const KNOB = '/data/runtime/vf-home-gpu-cuts.json';
const CLI_PATH = '/app/engines/fflow/src/core/pc_node_media_cli.py';
const POLICY = 'nvenc-high-qp14-v1';
const CUT_OUT_RE = /\/(?:chunk-fx|chunk-layers)-\d+\.mp4$/;
const DEFAULTS = Object.freeze({ enabled: true, maxConcurrent: 4, cliTimeoutMs: 210000, recipes: ['chunk-fx', 'chunk-layers'] });

function readKnob(file = KNOB) {
  const out = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.enabled === false) out.enabled = false;
    if (Number.isInteger(raw?.maxConcurrent) && raw.maxConcurrent >= 1 && raw.maxConcurrent <= 12) out.maxConcurrent = raw.maxConcurrent;
    if (Number.isInteger(raw?.cliTimeoutMs) && raw.cliTimeoutMs >= 30000 && raw.cliTimeoutMs <= 600000) out.cliTimeoutMs = raw.cliTimeoutMs;
    if (Array.isArray(raw?.recipes)) out.recipes = raw.recipes.filter(x => typeof x === 'string');
  } catch { /* defaults */ }
  return out;
}

function stripKePrefix(args) {
  if (!Array.isArray(args) || args.length < 10) return null;
  if (args[0] !== '-y' || args[1] !== '-hide_banner' || args[2] !== '-loglevel' || args[3] !== 'error') return null;
  // 2026.11.27 withFfmpegThreadArgs puts -filter_threads N -filter_complex_threads N at the front
  // and positional -threads N before every -i and before the output; strip all thread caps cleanly
  // so pc_node_media_recipes.py sees the exact canonical recipe shape.
  const rest = [];
  for (let i = 4; i < args.length; i++) {
    const tok = args[i];
    if ((tok === '-threads' || tok === '-filter_threads' || tok === '-filter_complex_threads')
        && i + 1 < args.length && /^(?:[1-9]|1[0-6]|[1-9][0-9])$/.test(String(args[i + 1]))) {
      i += 1;
      continue;
    }
    rest.push(tok);
  }
  if (rest.length < 6) return null;
  const out = rest[rest.length - 1];
  if (typeof out !== 'string' || !CUT_OUT_RE.test(out)) return null;
  const kind = out.includes('/chunk-fx-') ? 'chunk-fx' : 'chunk-layers';
  return { kind, argv: rest };
}

class CutOffloadChild extends EventEmitter {
  constructor(file, args, opts, baseSpawn, request, kind, cfg, stats, onDone) {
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
    this._start(file, args, opts, baseSpawn, request, kind, cfg, stats, onDone);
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

  _finish(code, signal) {
    if (this._closed) return;
    this._closed = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdout.push(null);
    this.stderr.push(null);
    setImmediate(() => this.emit('close', code, signal));
  }

  _start(file, args, opts, baseSpawn, request, kind, cfg, stats, onDone) {
    const t0 = Date.now();
    const b64 = Buffer.from(JSON.stringify(request)).toString('base64');
    const cli = baseSpawn('python', ['-B', CLI_PATH, b64], { stdio: ['ignore', 'pipe', 'pipe'] });
    this._activeChild = cli;
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        try { cli.kill('SIGKILL'); } catch {}
      }
    }, cfg.cliTimeoutMs);
    timer.unref?.();

    cli.stdout?.on('data', chunk => { out += chunk.toString('utf8'); });
    cli.on('error', () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      onDone();
      this._fallback(file, args, opts, baseSpawn, kind, 'cli_spawn_error', stats);
    });
    cli.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      onDone();
      if (this._aborted) {
        stats.aborted++;
        this._finish(null, this._killSig || 'SIGTERM');
        return;
      }
      let parsed = null;
      if (code === 0 && out.trim()) {
        try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch { parsed = null; }
      }
      if (parsed?.offloaded === true && parsed.metadata?.verified === true
          && parsed.metadata.lane === 'gpu' && parsed.metadata.gpuPolicy === POLICY) {
        const ms = Date.now() - t0;
        stats.gpu++;
        stats.byRecipe[kind].gpu++;
        stats.avgGpuMs = Math.round(stats.avgGpuMs + (ms - stats.avgGpuMs) / Math.min(stats.gpu, 100));
        stats.lastGpuAt = new Date().toISOString();
        this._finish(0, null);
        return;
      }
      const reason = parsed?.metadata?.reason || (code === 0 ? 'not_offloaded' : `cli_exit_${code}`);
      this._fallback(file, args, opts, baseSpawn, kind, reason, stats);
    });
  }

  _fallback(file, args, opts, baseSpawn, kind, reason, stats) {
    if (this._aborted) {
      stats.aborted++;
      this._finish(null, this._killSig || 'SIGTERM');
      return;
    }
    stats.fallback++;
    stats.byRecipe[kind].fallback++;
    stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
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
}

function install({ knobFile = KNOB } = {}) {
  if (globalThis.__vfHomeGpuCuts?.version === 'home-gpu-cuts-v1') return globalThis.__vfHomeGpuCuts;
  const stats = {
    version: 'home-gpu-cuts-v1',
    since: new Date().toISOString(),
    attempted: 0,
    gpu: 0,
    fallback: 0,
    aborted: 0,
    skippedBusy: 0,
    active: 0,
    avgGpuMs: 0,
    lastGpuAt: null,
    byRecipe: { 'chunk-fx': { attempted: 0, gpu: 0, fallback: 0 }, 'chunk-layers': { attempted: 0, gpu: 0, fallback: 0 } },
    reasons: {},
  };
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
        const okStdio = Array.isArray(stdio) && stdio[0] === 'ignore' && stdio[1] === 'pipe' && stdio[2] === 'pipe';
        if (okStdio) {
          const parsed = stripKePrefix(args);
          if (parsed) {
            const c = getCfg();
            if (c.enabled && c.recipes.includes(parsed.kind)) {
              const hc = globalThis.__vfHomeCapabilities;
              const homeUp = hc?.ready === true && (Date.now() - (hc.checkedAt || 0)) < 45000;
              if (homeUp) {
                if (stats.active < c.maxConcurrent) {
                  stats.active++;
                  stats.attempted++;
                  stats.byRecipe[parsed.kind].attempted++;
                  let released = false;
                  const onDone = () => { if (!released) { released = true; stats.active = Math.max(0, stats.active - 1); } };
                  const request = { argv: parsed.argv, options: { timeoutMs: Math.min(c.cliTimeoutMs, 600000) } };
                  return new CutOffloadChild(file, args, opts, baseSpawn, request, parsed.kind, c, stats, onDone);
                } else {
                  stats.skippedBusy++;
                }
              }
            }
          }
        }
      }
    } catch { /* fall through to baseSpawn */ }
    return baseSpawn.call(this, file, args, opts);
  };
  wrapped.__vfSpawnProxy = baseSpawn.__vfSpawnProxy;
  wrapped.original = baseSpawn.original || baseSpawn;
  wrapped.__vfHomeGpuCutsBase = baseSpawn;
  childProcess.spawn = wrapped;
  require('node:module').syncBuiltinESMExports();

  const api = {
    version: 'home-gpu-cuts-v1',
    stats,
    uninstall() {
      if (childProcess.spawn === wrapped) {
        childProcess.spawn = baseSpawn;
        require('node:module').syncBuiltinESMExports();
      }
      delete globalThis.__vfHomeGpuCuts;
      return true;
    },
  };
  globalThis.__vfHomeGpuCuts = api;
  return api;
}

module.exports = { install, stripKePrefix, readKnob, KNOB, DEFAULTS };
