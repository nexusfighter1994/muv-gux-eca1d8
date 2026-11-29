'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const { pathToFileURL } = require('node:url');
const util = require('node:util');
const {
  createSpawnProxy,
  install,
  uninstall,
  installExecFile,
  uninstallExecFile,
  nativeShape,
  parseShape,
  parseExecFileShape,
  VERSION,
} = require('../node/spawn-proxy.cjs');

// Native exec (stock qAt / z1t shape) with the spawn function injected.
class Bfe extends Error { constructor(e, r, { stderr } = {}) { super(`${e} timed out after ${r}ms`); this.code = 'FFMPEG_TIMEOUT'; this.stderr = stderr; } }
function qAt(bmi, publish, e, t, { timeoutMs: r = 12e4, signal: n, onSpawn: i, detached = false, stdio = ['ignore', 'pipe', 'pipe'], env } = {}) {
  return new Promise((a, s) => {
    const opts = { stdio };
    if (detached) opts.detached = true;
    if (env !== undefined) opts.env = env;
    let l; try { l = bmi(e, t, opts); } catch (h) { s(h); return; }
    if (l.pid && publish({ pid: l.pid, engine: 'ffmpeg' }), typeof i == 'function') try { i(l); } catch {}
    let c = '', u = '', d = !1, p = () => { d = !0, l.kill('SIGTERM'); };
    n?.aborted ? p() : n?.addEventListener('abort', p, { once: !0 });
    let f = setTimeout(() => { n?.removeEventListener('abort', p), l.kill('SIGKILL'), s(new Bfe(e, r, { stderr: u })); }, r);
    l.stdout?.on('data', h => { c += h; }), l.stderr?.on('data', h => { u += h; });
    l.once('error', h => { clearTimeout(f), n?.removeEventListener('abort', p), s(h); });
    l.once('close', h => { clearTimeout(f), n?.removeEventListener('abort', p), d ? s(Object.assign(new Error(`${e} aborted`), { name: 'AbortError' })) : h === 0 ? a({ stdout: c, stderr: u }) : s(new Error(`${e} exited with code ${h}: ${u.slice(0, 500)}`)); });
  });
}
const settle = p => p.then(v => ({ ok: v }), e => ({ err: { name: e.name, code: e.code, message: e.message } }));

function setup(extra = {}) {
  const published = [];
  const proxy = createSpawnProxy({ unref: false, publish: m => published.push(m), ...extra });
  const viaProxy = (...a) => qAt((f, args, o) => proxy.spawn(f, args, o), () => {}, ...a);
  const viaNative = (...a) => qAt(childProcess.spawn, () => {}, ...a);
  return { proxy, published, viaProxy, viaNative };
}

test('v3 parseShape allows ffmpeg/ffprobe, python/python3 (incl. detached), hyperframes, remotion, home-*-cli and rejects unsupported options', () => {
  const stdio = ['ignore', 'pipe', 'pipe'];
  assert.equal(VERSION, 'spawn-proxy-v4');

  // ffmpeg / ffprobe
  assert.equal(parseShape('/usr/bin/ffmpeg', ['-version'], { stdio })?.engine, 'ffmpeg');
  assert.equal(parseShape('ffprobe', ['-v', 'error'], { stdio, cwd: '/tmp', detached: true })?.engine, 'ffmpeg');
  assert.ok(nativeShape('ffmpeg', ['-version'], { stdio: ['pipe', 'pipe', 'pipe'] }));
  assert.ok(nativeShape('ffmpeg', ['-version'], undefined));

  // python / python3 with detached: true (pc_node_*_cli.py shape via z1t)
  const pyShape = parseShape('/usr/bin/python3', ['-B', '/app/engines/fflow/src/core/pc_node_media_cli.py', 'abc'], { stdio, detached: true });
  assert.ok(pyShape);
  assert.equal(pyShape.engine, null);
  assert.equal(pyShape.helperOpts.detached, true);
  assert.equal(pyShape.hasStdin, false);
  assert.ok(parseShape('python', ['-B', 'script.py'], { stdio, detached: true, cwd: '/tmp', env: { FOO: '1' } }));
  assert.ok(parseShape('python3', ['-c', 'print(1)'], undefined));

  // hyperframes direct binary (exact hyperframes-cli.js shape: no stdio, detached: true, env)
  const hfDirect = parseShape('/app/node_modules/.bin/hyperframes', ['validate', '--json', '/tmp/proj'], {
    detached: true,
    env: { PATH: '/usr/bin', HYPERFRAMES_SKIP_SKILLS: '1', UNDEF_VAL: undefined },
  });
  assert.ok(hfDirect);
  assert.equal(hfDirect.engine, 'frameshift');
  assert.equal(hfDirect.helperOpts.detached, true);
  assert.equal(hfDirect.hasStdin, true);
  assert.deepEqual(hfDirect.helperOpts.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal('UNDEF_VAL' in hfDirect.helperOpts.env, false);

  // hyperframes invoked via node / node.real
  const hfNode = parseShape('/usr/local/bin/node.real', ['/app/node_modules/hyperframes/bin/hyperframes.mjs', 'lint'], { detached: true });
  assert.ok(hfNode);
  assert.equal(hfNode.engine, 'frameshift');

  // remotion-engine & vf-custom/home-*-cli.mjs via node / node.real
  assert.equal(parseShape('/usr/local/bin/node.real', ['/app/render/remotion-engine/cli.mjs'], { stdio, detached: true })?.engine, 'remotion');
  assert.ok(parseShape('/usr/local/bin/node.real', ['/app/server/dist/vf-custom/home-camera-cli.mjs', 'b64'], { stdio, detached: true }));
  assert.equal(parseShape('/usr/local/bin/node.real', ['/app/server/dist/vf-custom/home-camera-cli.mjs', 'b64'], undefined), null);
  assert.equal(parseShape('/usr/local/bin/node.real', ['/tmp/random.js'], { stdio }), null);

  // Unsupported stdio / options / unknown bins MUST fall back to native (return null)
  assert.equal(parseShape('ffmpeg', [], { stdio: 'pipe' }), null);
  assert.equal(parseShape('python3', [], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }), null);
  assert.equal(parseShape('hyperframes', [], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }), null);
  assert.equal(parseShape('hyperframes', [], { stdio: ['inherit', 'pipe', 'pipe'] }), null);
  assert.equal(parseShape('python3', [], { stdio, shell: true }), null);
  assert.equal(parseShape('python3', [], { stdio, signal: new AbortController().signal }), null);
  assert.equal(parseShape('hyperframes', [], { env: { BAD: { nested: 1 } } }), null);
  assert.equal(parseShape('ps', ['-axo', 'pid=,ppid='], { stdio }), null);
  assert.equal(parseShape('echo', ['hi'], { stdio }), null);
});

test('python3 with detached: true proxies cleanly with stdout, stderr, exit codes, env, and abort kill', async () => {
  const { proxy, viaProxy } = setup();
  try {
    const ok = await viaProxy('python3', ['-c', 'import os,sys; print(os.environ.get("VF_TEST_TAG",""), os.getcwd()); sys.stderr.write("err-ok")'], {
      detached: true,
      env: { ...process.env, VF_TEST_TAG: 'proxy-v3' },
    });
    assert.match(ok.stdout, /^proxy-v3 /);
    assert.equal(ok.stderr, 'err-ok');
    assert.equal(proxy.stats.proxied, 1);
    assert.equal(proxy.stats.byBin.python3, 1);
    assert.equal(proxy.stats.native, 0);

    const failRes = await settle(viaProxy('python3', ['-c', 'import sys; sys.stderr.write("boom"); sys.exit(7)'], { detached: true }));
    assert.match(failRes.err.message, /exited with code 7: boom/);

    const ac = new AbortController();
    const sleeping = settle(viaProxy('python3', ['-c', 'import time; time.sleep(30)'], { detached: true, signal: ac.signal }));
    setTimeout(() => ac.abort(), 250);
    assert.equal((await sleeping).err.name, 'AbortError');
    assert.equal(proxy.stats.byBin.python3, 3);
    assert.equal(proxy.stats.native, 0);
  } finally { proxy.close(); }
});

test('hyperframes binary & node .../hyperframes/... proxy cleanly and publish engine=frameshift in ALS context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-hf-proxy-'));
  const hfDir = path.join(dir, 'hyperframes');
  fs.mkdirSync(hfDir, { recursive: true });
  const hfScript = path.join(hfDir, 'cli.mjs');
  fs.writeFileSync(hfScript, 'console.log(JSON.stringify({ ok: true, arg: process.argv[2], skip: process.env.HYPERFRAMES_SKIP_SKILLS }));\n');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeBin = path.join(binDir, 'hyperframes');
  fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${hfScript}" "$@"\n`);
  fs.chmodSync(fakeBin, 0o755);

  const als = new AsyncLocalStorage();
  const seen = [];
  const proxy = createSpawnProxy({ unref: false, publish: m => seen.push({ ...m, store: als.getStore() }) });
  try {
    const r1 = await als.run({ slot: 'hf-direct' }, () => new Promise((resolve, reject) => {
      const c = proxy.spawn(fakeBin, ['validate'], {
        detached: true,
        env: { ...process.env, HYPERFRAMES_SKIP_SKILLS: '1' },
      });
      let out = '';
      c.stdout.on('data', d => { out += d; });
      c.once('error', reject);
      c.once('close', code => resolve({ code, out }));
    }));
    assert.equal(r1.code, 0);
    assert.deepEqual(JSON.parse(r1.out), { ok: true, arg: 'validate', skip: '1' });

    const r2 = await als.run({ slot: 'hf-node' }, () => new Promise((resolve, reject) => {
      const c = proxy.spawn(process.execPath, [hfScript, 'lint'], {
        detached: true,
        env: { ...process.env, HYPERFRAMES_SKIP_SKILLS: '1' },
      });
      let out = '';
      c.stdout.on('data', d => { out += d; });
      c.once('error', reject);
      c.once('close', code => resolve({ code, out }));
    }));
    assert.equal(r2.code, 0);
    assert.deepEqual(JSON.parse(r2.out), { ok: true, arg: 'lint', skip: '1' });

    assert.equal(proxy.stats.proxied, 2);
    assert.equal(proxy.stats.native, 0);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].engine, 'frameshift');
    assert.deepEqual(seen[0].store, { slot: 'hf-direct' });
    assert.equal(seen[1].engine, 'frameshift');
    assert.deepEqual(seen[1].store, { slot: 'hf-node' });
  } finally {
    proxy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unsupported stdio (ipc / fd>2) cleanly falls back to native spawn', async () => {
  let nativeCalls = 0;
  const fakeNative = (file, args, opts) => {
    nativeCalls++;
    return childProcess.spawn(file, args, opts);
  };
  const proxy = createSpawnProxy({ originalSpawn: fakeNative, unref: false });
  try {
    const code = await new Promise((resolve, reject) => {
      const c = proxy.spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
      c.once('error', reject);
      c.once('close', resolve);
    });
    assert.equal(code, 0);
    assert.equal(nativeCalls, 1);
    assert.equal(proxy.stats.native, 1);
    assert.equal(proxy.stats.proxied, 0);
    assert.ok((proxy.stats.nativeByBin['node'] || 0) + (proxy.stats.nativeByBin['node.real'] || 0) === 1);
  } finally { proxy.close(); }
});

test('success, failure exit and missing binary behave exactly like native spawn', async () => {
  const { proxy, viaProxy, viaNative } = setup();
  try {
    const [a, b] = [await settle(viaNative('ffmpeg', ['-hide_banner', '-version'])), await settle(viaProxy('ffmpeg', ['-hide_banner', '-version']))];
    assert.ok(a.ok && b.ok);
    assert.equal(b.ok.stdout, a.ok.stdout);
    const missing = path.join(os.tmpdir(), 'vf-no-such-input.mp4');
    const [c, d] = [await settle(viaNative('ffprobe', ['-v', 'error', missing])), await settle(viaProxy('ffprobe', ['-v', 'error', missing]))];
    assert.deepEqual(d, c);
    const ghost = path.join(os.tmpdir(), 'vf-missing-dir', 'ffmpeg');
    const [e, f] = [await settle(viaNative(ghost, ['-version'])), await settle(viaProxy(ghost, ['-version']))];
    assert.equal(f.err.code, e.err.code);
    assert.equal(f.err.code, 'ENOENT');
    const events = spawnFn => new Promise(resolve => { const c = spawnFn(ghost, ['-v'], { stdio: ['ignore', 'pipe', 'pipe'] }), ev = [];
      for (const n of ['spawn', 'error', 'exit']) c.on(n, () => ev.push(n));
      c.on('close', () => resolve([...ev, 'close'])); });
    assert.deepEqual(await events((...a) => proxy.spawn(...a)), await events(childProcess.spawn));
    assert.equal(proxy.stats.proxied, 4);
    assert.equal(proxy.stats.helperStarts, 1, 'one helper serves all execs');
  } finally { proxy.close(); }
});

test('abort and timeout kill the process like native', async () => {
  const { proxy, viaProxy } = setup();
  try {
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:r=5', '-f', 'null', '-'];
    const controller = new AbortController();
    const running = settle(viaProxy('ffmpeg', args, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 400);
    assert.equal((await running).err.name, 'AbortError');
    const timed = await settle(viaProxy('ffmpeg', args, { timeoutMs: 400 }));
    assert.equal(timed.err.code, 'FFMPEG_TIMEOUT');
    const early = new AbortController(); early.abort();
    assert.equal((await settle(viaProxy('ffmpeg', args, { signal: early.signal }))).err.name, 'AbortError');
  } finally { proxy.close(); }
});

test('spawn accounting is published with the pid in the caller async context', async () => {
  const als = new AsyncLocalStorage();
  const seen = [];
  const proxy = createSpawnProxy({ unref: false, publish: m => seen.push({ ...m, store: als.getStore() }) });
  try {
    await als.run({ job: 'j1' }, () => qAt((f, a, o) => proxy.spawn(f, a, o), () => {}, 'ffmpeg', ['-hide_banner', '-version']));
    assert.equal(seen.length, 1);
    assert.ok(Number.isInteger(seen[0].pid) && seen[0].pid > 0);
    assert.equal(seen[0].engine, 'ffmpeg');
    assert.deepEqual(seen[0].store, { job: 'j1' });
  } finally { proxy.close(); }
});

test('a dead helper fails only its in-flight execs; later execs use native spawn', async () => {
  let t = 0;
  const { proxy, viaProxy } = setup({ now: () => t, retryMs: 1000 });
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:r=5', '-f', 'null', '-'];
  try {
    const inflight = settle(viaProxy('ffmpeg', args, { timeoutMs: 20000 }));
    await new Promise(r => setTimeout(r, 300));
    process.kill(proxy.stats.helperPid, 'SIGKILL');
    const r = await inflight;
    assert.equal(r.err.code, 'ESPAWNHELPER');
    const native = await settle(viaProxy('ffmpeg', ['-hide_banner', '-version']));
    assert.ok(native.ok);
    assert.equal(proxy.stats.native, 1);
    t = 2000;
    assert.ok((await settle(viaProxy('ffmpeg', ['-hide_banner', '-version']))).ok);
    assert.equal(proxy.stats.helperStarts, 2, 'helper restarted after retryMs');
  } finally { proxy.close(); }
});

test('install() reaches ESM `import {spawn}` bindings and uninstall() restores them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-spawn-esm-'));
  const file = path.join(dir, 'probe.mjs');
  fs.writeFileSync(file, "import {spawn} from 'node:child_process';export const current=()=>spawn;");
  const mod = await import(pathToFileURL(file).href);
  const original = mod.current();
  try {
    const proxy = install({ unref: false });
    assert.equal(mod.current().__vfSpawnProxy, proxy);
    assert.equal(globalThis.__vfSpawnProxy, proxy);
    const out = await qAt(mod.current(), () => {}, 'ffmpeg', ['-hide_banner', '-version']);
    assert.match(out.stdout, /ffmpeg version/);
    assert.equal(proxy.stats.proxied, 1);
  } finally {
    uninstall();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(mod.current(), original);
});

test('vf-ffmpeg-boost wraps proxy.spawn underneath outer wrapper without breaking python3 or ffmpeg', async () => {
  const boost = require('../node/vf-ffmpeg-boost.cjs');
  const proxy = createSpawnProxy({ unref: false });
  const boostApi = boost.install({ targetProxy: proxy });
  try {
    const seenOuter = [];
    const outerSpawn = (file, args, opts) => {
      seenOuter.push({ file, args: args.slice() });
      return proxy.spawn(file, args, opts);
    };
    const rPy = await qAt(outerSpawn, () => {}, 'python3', ['-c', 'print("ok-py")'], { detached: true });
    assert.equal(rPy.stdout.trim(), 'ok-py');
    const rFf = await qAt(outerSpawn, () => {}, 'ffmpeg', ['-hide_banner', '-version']);
    assert.match(rFf.stdout, /ffmpeg version/);
    assert.equal(seenOuter.length, 2);
    assert.equal(proxy.stats.proxied, 2);
    assert.equal(proxy.stats.byBin.python3, 1);
    assert.equal(proxy.stats.byBin.ffmpeg, 1);
    assert.equal(boostApi.stats.errors, 0);
    assert.equal(boostApi.stats.passThrough, 1);
  } finally {
    boostApi.uninstall();
    proxy.close();
  }
});

test('v4 execFile proxies ffprobe/ffmpeg (callback, promisify, getBuiltinModule, timeout, abort, maxBuffer) and falls back cleanly', async () => {
  assert.ok(parseExecFileShape('ffprobe', ['-v', 'error'], { timeout: 10000, maxBuffer: 262144 }));
  assert.ok(parseExecFileShape('ffprobe', ['-version'], { timeout: 30000, windowsHide: true, signal: new AbortController().signal }));
  assert.equal(parseExecFileShape('ffprobe', ['-version'], { shell: true }), null);
  assert.equal(parseExecFileShape('node', ['-v'], {}), null);

  const proxy = install({ unref: false });
  try {
    // 1. Callback shape (exact gpu-render-events.mjs pattern via getBuiltinModule!)
    const builtinCp = process.getBuiltinModule('child_process');
    const cbRes = await new Promise((resolve, reject) => {
      builtinCp.execFile('ffprobe', ['-version'], { timeout: 10000, maxBuffer: 262144 }, (err, stdout, stderr) => {
        if (err) return reject(err);
        resolve({ stdout, stderr });
      });
    });
    assert.match(cbRes.stdout, /ffprobe version/i);
    assert.equal(proxy.stats.execFileProxied, 1);
    assert.equal(proxy.stats.proxied, 1);

    // 2. util.promisify(childProcess.execFile) shape (exact motion-offload/worker.mjs pattern!)
    const execFileAsync = util.promisify(childProcess.execFile);
    const prRes = await execFileAsync('ffmpeg', ['-hide_banner', '-version'], { timeout: 10000, windowsHide: true });
    assert.match(prRes.stdout, /ffmpeg version/i);
    assert.equal(proxy.stats.execFileProxied, 2);

    // 3. Non-zero exit code matches native execFile contract
    const missing = path.join(os.tmpdir(), 'vf-execfile-no-such-file.mp4');
    await assert.rejects(
      () => execFileAsync('ffprobe', ['-v', 'error', missing], { timeout: 10000 }),
      err => err && err.code !== 0 && typeof err.stderr === 'string'
    );
    assert.equal(proxy.stats.execFileProxied, 3);

    // 4. maxBuffer exceeded returns ERR_CHILD_PROCESS_STDIO_MAXBUFFER
    await assert.rejects(
      () => execFileAsync('ffmpeg', ['-hide_banner', '-version'], { maxBuffer: 16 }),
      err => err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    );

    // 5. AbortSignal aborts cleanly
    const ac = new AbortController();
    const abortP = execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:r=5', '-f', 'null', '-'], { signal: ac.signal });
    setTimeout(() => ac.abort(), 250);
    await assert.rejects(() => abortP, err => err && err.code === 'ABORT_ERR');

    // 6. Timeout kills cleanly
    await assert.rejects(
      () => execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:r=5', '-f', 'null', '-'], { timeout: 300 }),
      err => err && err.killed === true
    );

    // 7. Unsupported bin falls back natively without error
    const nativeRes = await execFileAsync(process.execPath, ['-e', 'console.log("native-ok")'], { timeout: 5000 });
    assert.equal(nativeRes.stdout.trim(), 'native-ok');
    assert.equal(proxy.stats.execFileNative, 1);

    // 8. uninstallExecFile restores execFile without killing proxy, installExecFile re-attaches cleanly
    assert.equal(uninstallExecFile(), true);
    assert.equal(childProcess.execFile.__vfExecFileProxy, undefined);
    assert.equal(installExecFile(proxy), true);
    assert.equal(childProcess.execFile.__vfExecFileProxy, proxy);
  } finally {
    uninstall();
  }
  assert.equal(childProcess.execFile.__vfExecFileProxy, undefined);
});
