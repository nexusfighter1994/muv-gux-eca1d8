'use strict';
// Small-RSS spawn helper v2 (see spawn-proxy.cjs). Supports stdio ignore/pipe, optional cwd,
// detached process groups, plain env, and stdin forwarding over IPC. Exits (killing its children)
// when the main process goes away.
const { spawn } = require('node:child_process');

const children = new Map();
const send = message => { try { process.send(message); } catch { /* main gone */ } };

function killEntry(entry, signal) {
  if (!entry || !entry.child) return;
  const sig = signal || 'SIGTERM';
  if (entry.detached && entry.child.pid) {
    try { process.kill(-entry.child.pid, sig); return; } catch { /* fallback to direct kill */ }
  }
  try { entry.child.kill(sig); } catch { /* already gone */ }
}

process.on('message', message => {
  if (!message || typeof message !== 'object') return;
  if (message.op === 'kill') {
    killEntry(children.get(message.id), message.signal);
    return;
  }
  if (message.op === 'stdin_data') {
    const entry = children.get(message.id);
    if (entry?.child?.stdin && !entry.child.stdin.destroyed) {
      const c = message.chunk;
      try { entry.child.stdin.write(Buffer.isBuffer(c) ? c : Buffer.from(c.buffer, c.byteOffset, c.byteLength)); } catch {}
    }
    return;
  }
  if (message.op === 'stdin_end') {
    const entry = children.get(message.id);
    if (entry?.child?.stdin && !entry.child.stdin.destroyed) {
      try { entry.child.stdin.end(); } catch {}
    }
    return;
  }
  if (message.op !== 'spawn') return;
  const { id, file, args, opts = {} } = message;
  const spawnOpts = { stdio: opts.stdio || ['ignore', 'pipe', 'pipe'] };
  if (typeof opts.cwd === 'string') spawnOpts.cwd = opts.cwd;
  if (opts.detached === true) spawnOpts.detached = true;
  if (opts.env && typeof opts.env === 'object') spawnOpts.env = opts.env;
  let child;
  try {
    child = spawn(file, args, spawnOpts);
  } catch (error) {
    send({ op: 'error', id, error: plain(error) });
    send({ op: 'close', id, code: null, signal: null });
    return;
  }
  const entry = { child, detached: opts.detached === true };
  children.set(id, entry);
  if (child.stdin) child.stdin.on('error', () => {});
  child.once('spawn', () => send({ op: 'spawned', id, pid: child.pid }));
  if (child.stdout) child.stdout.on('data', chunk => send({ op: 'data', id, fd: 1, chunk }));
  if (child.stderr) child.stderr.on('data', chunk => send({ op: 'data', id, fd: 2, chunk }));
  child.once('error', error => send({ op: 'error', id, error: plain(error) }));
  child.once('exit', (code, signal) => send({ op: 'exit', id, code, signal }));
  child.once('close', (code, signal) => { children.delete(id); send({ op: 'close', id, code, signal }); });
});

function plain(error) {
  return { message: String(error?.message || error), code: error?.code, errno: error?.errno, syscall: error?.syscall,
    path: error?.path, spawnargs: error?.spawnargs };
}

process.on('disconnect', () => {
  for (const entry of children.values()) killEntry(entry, 'SIGKILL');
  process.exit(0);
});
send({ op: 'ready', pid: process.pid });

