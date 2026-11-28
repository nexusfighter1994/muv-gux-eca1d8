'use strict';
// Main-thread relief for native ffmpeg/ffprobe/python/hyperframes/remotion/home-cli execs (v3, 2026-11-28).
//
// libuv spawns with fork(): at 3.8+ GB RSS a native spawn freezes the Node event loop for 60-195 ms
// vs ~0.22 ms via the small-RSS helper process (~400-800x faster). v3 expands safe matching to:
//   - ffmpeg / ffprobe (stdio ['ignore'|'pipe','pipe','pipe'] or default, optional cwd/detached/env)
//   - python / python3 (stdio ['ignore'|'pipe','pipe','pipe'] or default, optional cwd/detached/env)
//   - hyperframes binary & node .../hyperframes/... (stdio ['ignore'|'pipe','pipe','pipe'] or default,
//     optional cwd/detached/env, publishes engine='frameshift' on vidforge:child-process-spawn)
//   - node / node.real for remotion-engine (engine='remotion') and vf-custom/home-*-cli.mjs
//     (stdio ['ignore','pipe','pipe'], optional cwd/detached/env)
// Fail-closed: any unsupported option (shell, signal, fd > 2, ipc, inherit, non-plain env, unknown bin)
// or helper unavailability falls back directly to native originalSpawn.
const childProcess = require('node:child_process');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const { AsyncResource } = require('node:async_hooks');
const diagnostics = require('node:diagnostics_channel');

const VERSION = 'spawn-proxy-v3';
const HELPER = path.join(__dirname, 'spawn-helper.cjs');
const FFMPEG_BINS = new Set(['ffmpeg', 'ffprobe']);
const PYTHON_BINS = new Set(['python', 'python3']);
const HYPERFRAMES_BINS = new Set(['hyperframes']);
const NODE_BINS = new Set(['node', 'node.real']);
const ALLOWED_OPT_KEYS = new Set(['stdio', 'cwd', 'detached', 'env']);
const SPAWN_CHANNEL = 'vidforge:child-process-spawn';

function binBase(file) {
  return path.basename(file).replace(/\.(?:exe|cmd)$/i, '');
}

function normalizeStdio(stdio) {
  if (stdio === undefined) return ['pipe', 'pipe', 'pipe'];
  if (!Array.isArray(stdio) || stdio.length !== 3) return null;
  if ((stdio[0] === 'ignore' || stdio[0] === 'pipe') && stdio[1] === 'pipe' && stdio[2] === 'pipe') {
    return [stdio[0], 'pipe', 'pipe'];
  }
  return null;
}

function cleanEnv(env) {
  if (env === undefined) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    out[k] = String(v);
  }
  return out;
}

function parseShape(file, args, options) {
  if (typeof file !== 'string' || !Array.isArray(args)) return null;
  if (!args.every(a => typeof a === 'string')) return null;
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) return null;
  const base = binBase(file);
  let engine = null;
  let allowPipeStdin = false;
  if (FFMPEG_BINS.has(base)) {
    engine = 'ffmpeg';
    allowPipeStdin = true;
  } else if (PYTHON_BINS.has(base)) {
    engine = null;
    allowPipeStdin = true;
  } else if (HYPERFRAMES_BINS.has(base)) {
    engine = 'frameshift';
    allowPipeStdin = true;
  } else if (NODE_BINS.has(base) && typeof args[0] === 'string') {
    if (args[0].includes('/remotion-engine/')) {
      engine = 'remotion';
      allowPipeStdin = false;
    } else if (args[0].includes('/hyperframes/')) {
      engine = 'frameshift';
      allowPipeStdin = true;
    } else if (args[0].includes('/vf-custom/home-') && args[0].endsWith('-cli.mjs')) {
      engine = null;
      allowPipeStdin = false;
    } else {
      return null;
    }
  } else {
    return null;
  }

  const opts = options || {};
  for (const k of Object.keys(opts)) {
    if (!ALLOWED_OPT_KEYS.has(k)) return null;
  }
  const stdio = normalizeStdio(opts.stdio);
  if (!stdio) return null;
  if (!allowPipeStdin && stdio[0] !== 'ignore') return null;
  if (opts.cwd !== undefined && typeof opts.cwd !== 'string') return null;
  if (opts.detached !== undefined && typeof opts.detached !== 'boolean') return null;
  const env = cleanEnv(opts.env);
  if (env === null) return null;

  return {
    engine,
    helperOpts: {
      stdio,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.detached === true ? { detached: true } : {}),
      ...(env !== undefined ? { env } : {}),
    },
    hasStdin: stdio[0] === 'pipe',
  };
}

function nativeShape(file, args, options) {
  return parseShape(file, args, options) !== null;
}

class ProxyChild extends EventEmitter {
  constructor(file, args, proxy, id, hasStdin = false) {
    super();
    this.pid = undefined;
    this.stdin = hasStdin ? new Writable({
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        proxy._send({ op: 'stdin_data', id, chunk: buf });
        cb();
      },
      final(cb) {
        proxy._send({ op: 'stdin_end', id });
        cb();
      },
    }) : null;
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this.stdio = [this.stdin, this.stdout, this.stderr];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.connected = false;
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this._proxy = proxy;
    this._id = id;
    this._pendingKill = null;
    this._closed = false;
  }
  kill(signal = 'SIGTERM') {
    if (this.exitCode !== null || this.signalCode !== null || this._closed) return false;
    this.killed = true;
    if (this.pid === undefined) { this._pendingKill = signal; return true; }
    return this._proxy._send({ op: 'kill', id: this._id, signal });
  }
  ref() {}
  unref() {}
}

function createSpawnProxy({ originalSpawn = childProcess.spawn, fork = childProcess.fork, helperPath = HELPER,
  publish = message => diagnostics.channel(SPAWN_CHANNEL).publish(message), retryMs = 60000, now = Date.now,
  match = null, unref = true } = {}) {
  const stats = { version: VERSION, proxied: 0, native: 0, byBin: {}, nativeByBin: {}, helperStarts: 0, helperExits: 0, lastError: null };
  const children = new Map();
  let helper = null, ready = false, nextId = 1, downUntil = 0;

  function startHelper() {
    stats.helperStarts++;
    const h = fork(helperPath, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced', execArgv: [] });
    helper = h; ready = true; stats.helperPid = h.pid;
    h.on('message', onMessage);
    h.once('exit', (code, signal) => onHelperExit(h, `spawn helper exited (${code ?? signal})`));
    h.once('error', error => onHelperExit(h, String(error?.message || error)));
    if (unref) { h.unref(); h.channel?.unref?.(); }
  }

  function onHelperExit(h, reason) {
    if (helper !== h) return;
    stats.helperExits++; stats.lastError = reason;
    helper = null; ready = false; downUntil = now() + retryMs;
    for (const child of children.values()) fail(child, Object.assign(new Error(reason), { code: 'ESPAWNHELPER' }));
    children.clear();
  }

  function fail(child, error) {
    if (child._closed) return;
    if (child.listenerCount('error') > 0) child.emit('error', error);
    finish(child, null, 'SIGKILL');
  }

  function finish(child, code, signal) {
    if (child._closed) return;
    child._closed = true;
    if (child.exitCode === null && child.signalCode === null && !child._spawnFailed) {
      child.exitCode = code; child.signalCode = signal;
      child.emit('exit', code, signal);
    }
    child.stdout.push(null); child.stderr.push(null);
    const ended = s => (s.readableEnded || s.readableFlowing !== true ? Promise.resolve() : new Promise(r => s.once('end', r)));
    Promise.all([ended(child.stdout), ended(child.stderr)]).then(() => setImmediate(() => child.emit('close', code, signal)));
  }

  function onMessage(message) {
    const child = children.get(message?.id);
    if (!child) return;
    switch (message.op) {
      case 'spawned':
        child.pid = message.pid;
        child._published?.(message.pid);
        child.emit('spawn');
        if (child._pendingKill) { const s = child._pendingKill; child._pendingKill = null; proxy._send({ op: 'kill', id: child._id, signal: s }); }
        break;
      case 'data': { const c = message.chunk; (message.fd === 2 ? child.stderr : child.stdout).push(Buffer.isBuffer(c) ? c : Buffer.from(c.buffer, c.byteOffset, c.byteLength)); break; }
      case 'error': {
        const e = message.error || {};
        if (child.pid === undefined) child._spawnFailed = true;
        child.emit('error', Object.assign(new Error(e.message || 'spawn failed'), { code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs }));
        break;
      }
      case 'exit':
        child.exitCode = message.code; child.signalCode = message.signal;
        child.emit('exit', message.code, message.signal);
        break;
      case 'close': children.delete(child._id); finish(child, message.code, message.signal); break;
      default: break;
    }
  }

  function recordNative(file) {
    stats.native++;
    const nb = typeof file === 'string' && file ? binBase(file) : 'unknown';
    if (stats.nativeByBin[nb] !== undefined || Object.keys(stats.nativeByBin).length < 32) {
      stats.nativeByBin[nb] = (stats.nativeByBin[nb] || 0) + 1;
    }
  }

  const proxy = {
    stats,
    activeCount() { return children.size; },
    _send(message) { try { return !!helper && helper.send(message) !== false; } catch { return false; } },
    spawn(file, args, options) {
      const shape = match ? (match(file, args, options) ? { engine: 'ffmpeg', helperOpts: { stdio: ['ignore', 'pipe', 'pipe'] }, hasStdin: false } : null) : parseShape(file, args, options);
      if (!shape || now() < downUntil) { recordNative(file); return originalSpawn(file, args, options); }
      if (!ready) {
        try { startHelper(); } catch (error) { stats.lastError = String(error?.message || error); downUntil = now() + retryMs; recordNative(file); return originalSpawn(file, args, options); }
      }
      const id = nextId++;
      const child = new ProxyChild(file, args, proxy, id, shape.hasStdin);
      if (shape.engine) {
        const eng = shape.engine;
        child._published = AsyncResource.bind(pid => { try { publish({ pid, engine: eng }); } catch { /* accounting only */ } });
      }
      children.set(id, child);
      if (!proxy._send({ op: 'spawn', id, file, args, opts: shape.helperOpts })) {
        children.delete(id); recordNative(file);
        return originalSpawn(file, args, options);
      }
      stats.proxied++;
      const base = binBase(file);
      stats.byBin[base] = (stats.byBin[base] || 0) + 1;
      return child;
    },
    close() { const h = helper; if (h) { onHelperExit(h, 'spawn helper closed'); try { h.kill(); } catch { /* gone */ } } },
  };
  return proxy;
}

function install(options = {}) {
  if (childProcess.spawn.__vfSpawnProxy?.stats?.version === VERSION) return childProcess.spawn.__vfSpawnProxy;
  const original = childProcess.spawn.original || childProcess.spawn;
  const prevProxy = childProcess.spawn.__vfSpawnProxy || null;
  const proxy = createSpawnProxy({ originalSpawn: original, ...options });
  if (prevProxy?.stats) {
    proxy.stats.prevProxied = prevProxy.stats.proxied;
    proxy.stats.prevNative = prevProxy.stats.native;
  }
  const spawn = function spawn(file, args, opts) { return proxy.spawn(file, args, opts); };
  spawn.__vfSpawnProxy = proxy;
  spawn.original = original;
  childProcess.spawn = spawn;
  require('node:module').syncBuiltinESMExports();
  globalThis.__vfSpawnProxyPrev = prevProxy;
  globalThis.__vfSpawnProxy = proxy;
  return proxy;
}

function uninstall() {
  const current = childProcess.spawn;
  if (!current.__vfSpawnProxy) return false;
  childProcess.spawn = current.original;
  require('node:module').syncBuiltinESMExports();
  current.__vfSpawnProxy.close();
  return true;
}

module.exports = { createSpawnProxy, install, uninstall, nativeShape, parseShape, ProxyChild, SPAWN_CHANNEL, VERSION };
