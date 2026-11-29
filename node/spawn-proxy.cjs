'use strict';
// Main-thread relief for native ffmpeg/ffprobe/python/hyperframes/remotion/home-cli execs (v4, 2026-11-29).
//
// libuv spawns with fork(): at 3.8-5.6 GB RSS a native spawn/execFile freezes the Node event loop
// for 90-210 ms vs ~0.22 ms via the small-RSS helper process (~400-900x faster). v4 adds:
//   - child_process.execFile proxying for ffmpeg/ffprobe (incl. util.promisify.custom) so callers
//     like gpu-render-events.mjs & motion-offload/worker.mjs never freeze PID 21 with raw fork()!
//   - Zero-disruption live installExecFile(existingProxy) that reuses the already-running helper.
// v3 safe spawn matching retained:
//   - ffmpeg / ffprobe, python / python3, hyperframes binary & node .../hyperframes/...,
//     node / node.real for remotion-engine and vf-custom/home-*-cli.mjs.
// Fail-closed: any unsupported option (shell, fd > 2, ipc, inherit, non-plain env, unknown bin)
// or helper unavailability falls back directly to native originalSpawn / originalExecFile.
const childProcess = require('node:child_process');
const path = require('node:path');
const util = require('node:util');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const { AsyncResource } = require('node:async_hooks');
const diagnostics = require('node:diagnostics_channel');

const VERSION = 'spawn-proxy-v4';
const HELPER = path.join(__dirname, 'spawn-helper.cjs');
const FFMPEG_BINS = new Set(['ffmpeg', 'ffprobe']);
const PYTHON_BINS = new Set(['python', 'python3']);
const HYPERFRAMES_BINS = new Set(['hyperframes']);
const NODE_BINS = new Set(['node', 'node.real']);
const ALLOWED_OPT_KEYS = new Set(['stdio', 'cwd', 'detached', 'env']);
const ALLOWED_EXECFILE_OPT_KEYS = new Set([
  'timeout',
  'maxBuffer',
  'encoding',
  'windowsHide',
  'cwd',
  'env',
  'signal',
  'killSignal',
]);
const ALLOWED_ENCODINGS = new Set([undefined, 'utf8', 'utf-8', 'buffer']);
const DEFAULT_MAX_BUFFER = 1024 * 1024;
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

function normalizeExecFileArgs(file, args, options, callback) {
  let a = args;
  let o = options;
  let cb = callback;
  if (typeof a === 'function') {
    cb = a; a = []; o = {};
  } else if (!Array.isArray(a)) {
    cb = typeof o === 'function' ? o : undefined;
    o = a && typeof a === 'object' ? a : {};
    a = [];
  } else if (typeof o === 'function') {
    cb = o; o = {};
  }
  return { file, args: a, options: o || {}, callback: typeof cb === 'function' ? cb : null };
}

function parseExecFileShape(file, args, options) {
  if (typeof file !== 'string' || !Array.isArray(args)) return null;
  if (!args.every(a => typeof a === 'string')) return null;
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) return null;
  if (!FFMPEG_BINS.has(binBase(file))) return null;
  const opts = options || {};
  for (const k of Object.keys(opts)) {
    if (!ALLOWED_EXECFILE_OPT_KEYS.has(k)) return null;
  }
  if (!ALLOWED_ENCODINGS.has(opts.encoding)) return null;
  if (opts.cwd !== undefined && typeof opts.cwd !== 'string') return null;
  if (opts.timeout !== undefined && (typeof opts.timeout !== 'number' || !Number.isFinite(opts.timeout) || opts.timeout < 0)) return null;
  if (opts.maxBuffer !== undefined && (typeof opts.maxBuffer !== 'number' || !Number.isFinite(opts.maxBuffer) || opts.maxBuffer <= 0)) return null;
  if (opts.killSignal !== undefined && typeof opts.killSignal !== 'string' && typeof opts.killSignal !== 'number') return null;
  if (opts.signal !== undefined && (typeof opts.signal !== 'object' || opts.signal === null || typeof opts.signal.addEventListener !== 'function')) return null;
  const env = cleanEnv(opts.env);
  if (env === null) return null;
  return {
    spawnOpts: {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(env !== undefined ? { env } : {}),
    },
    timeout: opts.timeout || 0,
    maxBuffer: opts.maxBuffer || DEFAULT_MAX_BUFFER,
    encoding: opts.encoding === undefined ? 'utf8' : opts.encoding,
    killSignal: opts.killSignal || 'SIGTERM',
    signal: opts.signal || null,
  };
}

function runProxiedExecFile(proxy, file, args, shape, callback) {
  const cmd = args.length > 0 ? `${file} ${args.join(' ')}` : file;
  if (shape.signal?.aborted) {
    const child = new EventEmitter();
    child.killed = true;
    child.exitCode = null;
    child.signalCode = null;
    const err = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
      cause: shape.signal.reason,
      cmd,
    });
    if (callback) setImmediate(() => callback(err, shape.encoding === 'buffer' ? Buffer.alloc(0) : '', shape.encoding === 'buffer' ? Buffer.alloc(0) : ''));
    return child;
  }

  const child = proxy.spawn(file, args, shape.spawnOpts);
  const outChunks = [];
  const errChunks = [];
  let outBytes = 0;
  let errBytes = 0;
  let settled = false;
  let timedOut = false;
  let maxBufErr = null;
  let abortErr = null;
  let spawnErr = null;
  let timer = null;

  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (shape.signal && onAbort) {
      try { shape.signal.removeEventListener('abort', onAbort); } catch {}
    }
  };

  const formatBuf = (chunks) => {
    const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    return shape.encoding === 'buffer' ? buf : buf.toString(shape.encoding);
  };

  const done = (code, sig) => {
    if (settled) return;
    settled = true;
    cleanup();
    const stdout = formatBuf(outChunks);
    const stderr = formatBuf(errChunks);
    if (!callback) return;
    if (spawnErr) {
      spawnErr.cmd = cmd;
      spawnErr.stdout = stdout;
      spawnErr.stderr = stderr;
      callback(spawnErr, stdout, stderr);
      return;
    }
    if (abortErr) {
      abortErr.stdout = stdout;
      abortErr.stderr = stderr;
      callback(abortErr, stdout, stderr);
      return;
    }
    if (maxBufErr) {
      maxBufErr.stdout = stdout;
      maxBufErr.stderr = stderr;
      callback(maxBufErr, stdout, stderr);
      return;
    }
    if (code === 0 && !sig && !timedOut) {
      callback(null, stdout, stderr);
      return;
    }
    const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : stderr;
    const msg = `Command failed: ${cmd}${stderrStr ? `\n${stderrStr}` : ''}`;
    const err = Object.assign(new Error(msg), {
      killed: Boolean(child.killed || timedOut),
      code: code ?? null,
      signal: sig ?? null,
      cmd,
      stdout,
      stderr,
    });
    callback(err, stdout, stderr);
  };

  const onAbort = () => {
    if (settled) return;
    abortErr = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
      cause: shape.signal.reason,
      cmd,
    });
    try { child.kill(shape.killSignal); } catch {}
  };
  if (shape.signal) {
    shape.signal.addEventListener('abort', onAbort, { once: true });
  }

  if (shape.timeout > 0) {
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { child.kill(shape.killSignal); } catch {}
    }, shape.timeout);
    if (typeof timer.unref === 'function') timer.unref();
  }

  child.stdout?.on('data', chunk => {
    if (settled || maxBufErr) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    outBytes += buf.byteLength;
    if (outBytes > shape.maxBuffer) {
      maxBufErr = Object.assign(new RangeError('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        cmd,
      });
      try { child.kill(shape.killSignal); } catch {}
      return;
    }
    outChunks.push(buf);
  });

  child.stderr?.on('data', chunk => {
    if (settled || maxBufErr) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    errBytes += buf.byteLength;
    if (errBytes > shape.maxBuffer) {
      maxBufErr = Object.assign(new RangeError('stderr maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        cmd,
      });
      try { child.kill(shape.killSignal); } catch {}
      return;
    }
    errChunks.push(buf);
  });

  child.once('error', err => {
    spawnErr = err;
    if (child.pid === undefined) done(null, null);
  });

  child.once('close', (code, sig) => done(code, sig));
  return child;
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
  const stats = {
    version: VERSION,
    proxied: 0,
    native: 0,
    execFileProxied: 0,
    execFileNative: 0,
    byBin: {},
    nativeByBin: {},
    helperStarts: 0,
    helperExits: 0,
    lastError: null,
  };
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

function createExecFileWrapper(proxy, originalExecFile) {
  const execFile = function execFile(file, args, options, callback) {
    const norm = normalizeExecFileArgs(file, args, options, callback);
    const shape = parseExecFileShape(norm.file, norm.args, norm.options);
    if (!shape) {
      proxy.stats.execFileNative = (proxy.stats.execFileNative || 0) + 1;
      return originalExecFile.apply(childProcess, arguments);
    }
    proxy.stats.execFileProxied = (proxy.stats.execFileProxied || 0) + 1;
    return runProxiedExecFile(proxy, norm.file, norm.args, shape, norm.callback);
  };
  execFile[util.promisify.custom] = function execFilePromisified(file, args, options) {
    const norm = normalizeExecFileArgs(file, args, options, null);
    let childRef;
    const promise = new Promise((resolve, reject) => {
      childRef = execFile(norm.file, norm.args, norm.options, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout, stderr });
      });
    });
    promise.child = childRef;
    return promise;
  };
  execFile.__vfExecFileProxy = proxy;
  execFile.original = originalExecFile;
  return execFile;
}

function installExecFile(proxy = globalThis.__vfSpawnProxy) {
  if (!proxy || typeof proxy.spawn !== 'function') return false;
  if (childProcess.execFile.__vfExecFileProxy === proxy) return true;
  const original = childProcess.execFile.original || childProcess.execFile;
  if (proxy.stats.execFileProxied === undefined) proxy.stats.execFileProxied = 0;
  if (proxy.stats.execFileNative === undefined) proxy.stats.execFileNative = 0;
  childProcess.execFile = createExecFileWrapper(proxy, original);
  require('node:module').syncBuiltinESMExports();
  return true;
}

function uninstallExecFile() {
  const current = childProcess.execFile;
  if (!current || !current.__vfExecFileProxy) return false;
  childProcess.execFile = current.original;
  require('node:module').syncBuiltinESMExports();
  return true;
}

function install(options = {}) {
  if (childProcess.spawn.__vfSpawnProxy?.stats?.version === VERSION) {
    installExecFile(childProcess.spawn.__vfSpawnProxy);
    return childProcess.spawn.__vfSpawnProxy;
  }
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
  installExecFile(proxy);
  require('node:module').syncBuiltinESMExports();
  globalThis.__vfSpawnProxyPrev = prevProxy;
  globalThis.__vfSpawnProxy = proxy;
  return proxy;
}

function uninstall() {
  uninstallExecFile();
  const current = childProcess.spawn;
  if (!current.__vfSpawnProxy) return false;
  childProcess.spawn = current.original;
  require('node:module').syncBuiltinESMExports();
  current.__vfSpawnProxy.close();
  return true;
}

module.exports = {
  createSpawnProxy,
  createExecFileWrapper,
  install,
  uninstall,
  installExecFile,
  uninstallExecFile,
  nativeShape,
  parseShape,
  parseExecFileShape,
  ProxyChild,
  SPAWN_CHANNEL,
  VERSION,
};
