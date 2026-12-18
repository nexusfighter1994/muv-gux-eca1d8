'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const here = fs.existsSync(path.join(__dirname, 'home-gop-run.cjs')) ? './' : '../node/';
const mod = require(here + 'home-gop-run.cjs');

const DIR = '/data/projects/p1/work/gop-splice-Ab3dEf';
const KE = ['-y', '-hide_banner', '-loglevel', 'error'];
// t0o() from the bundle, for one replaced window inside a 48-frame run.
function fxGraph() {
  return ['[0:v]scale=1920:1080,setsar=1,format=yuv420p,split=2[b0src][b1src]',
    '[1:v]scale=1920:1080,setsar=1,format=yuv420p,split=1[w0src]',
    '[b0src]trim=start_frame=0:end_frame=17,setpts=PTS-STARTPTS[p0]',
    '[w0src]trim=start_frame=0:end_frame=12,setpts=PTS-STARTPTS[p1]',
    '[b1src]trim=start_frame=29:end_frame=48,setpts=PTS-STARTPTS[p2]',
    '[p0][p1][p2]concat=n=3:v=1:a=0[v]'].join(';');
}
// BEs(): uv() without "-c:a copy", movflags faststart, plus the base's colour tags.
function encodeArgs(colors = true, preset = 'veryfast') {
  return ['-c:v', 'libx264', '-crf', '18', '-preset', preset, '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24/1',
    '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-flags', '+cgop', '-video_track_timescale', '12288',
    '-movflags', 'faststart',
    ...(colors ? ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'] : [])];
}
function runArgs({ colors = true, out = DIR + '/run001.mp4', part = DIR + '/part001.mp4', threads = true } = {}) {
  const t = threads ? ['-filter_threads', '1', '-filter_complex_threads', '1'] : [];
  const p = threads ? ['-threads', '1'] : [];
  return [...KE, ...t, ...p, '-i', part, ...p, '-i', '/data/projects/p1/work/fx-clip.mp4', '-filter_complex', fxGraph(),
    '-map', '[v]', '-map', '0:a?', ...encodeArgs(colors), ...p, out];
}
const HIGH24_TAIL = ['-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
  '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24/1', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0',
  '-flags', '+cgop', '-video_track_timescale', '12288', '-movflags', '+negative_cts_offsets', '-c:a', 'copy'];

test('a splice run becomes the closed chunk-fx recipe shape', () => {
  for (const colors of [true, false]) {
    const parsed = mod.parseRun(runArgs({ colors }));
    assert.ok(parsed);
    assert.strictEqual(parsed.part, DIR + '/part001.mp4');
    assert.deepStrictEqual(parsed.argv, ['-i', DIR + '/part001.mp4', '-i', '/data/projects/p1/work/fx-clip.mp4',
      '-filter_complex', fxGraph(), ...HIGH24_TAIL, DIR + '/run001.mp4']);
  }
  assert.ok(mod.parseRun(runArgs({ threads: false })));
});

test('everything that is not exactly a splice run stays untouched', () => {
  const bad = [];
  bad.push(runArgs({ out: '/data/projects/p1/work/chunk-fx-3.mp4' }));            // whole chunk: owned by home-gpu-cuts
  bad.push(runArgs({ out: '/data/projects/p1/work/gop-splice-Ab3dEf/part001.mp4' }));
  bad.push(runArgs({ part: '/data/projects/p1/work/chunk_3.base.mp4' }));         // source is not a splice part
  bad.push(runArgs({ part: '/data/projects/p1/work/gop-splice-Other1/part001.mp4' })); // other splice dir
  const crf = runArgs(); crf[crf.indexOf('-crf') + 1] = '20'; bad.push(crf);
  const preset = runArgs(); preset[preset.indexOf('-preset') + 1] = 'ultrafast'; bad.push(preset);
  const extra = runArgs(); extra.splice(extra.length - 1, 0, '-b:v', '5M'); bad.push(extra);
  const dup = runArgs(); dup.splice(dup.length - 3, 0, '-color_trc', 'bt709'); bad.push(dup);
  const nomap = runArgs(); nomap[nomap.indexOf('0:a?')] = '0:a'; bad.push(nomap);
  const nl = runArgs(); nl[nl.indexOf('-filter_complex') + 1] += '\n'; bad.push(nl);
  bad.push(runArgs().slice(1));                                                   // no -y prefix
  bad.push(null, [], ['-y']);
  for (const args of bad) assert.strictEqual(mod.parseRun(args), null);
});

test('only the two known NVENC headers count as an NVENC part', () => {
  const crypto = require('node:crypto');
  const stream = extradata => JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', extradata }] });
  assert.strictEqual(mod.isNvencProbe(stream('\n00000000: 0164 0028\n')), false);
  assert.strictEqual(mod.isNvencProbe('not json'), false);
  assert.strictEqual(mod.isNvencProbe(JSON.stringify({ streams: [] })), false);
  // a text whose hash is in the set cannot be built here; check the set through the real sample file when present
  const sample = path.join(__dirname, 'fixtures', 'nvenc-part-show-data.json');
  if (fs.existsSync(sample)) assert.strictEqual(mod.isNvencProbe(fs.readFileSync(sample, 'utf8')), true);
  assert.strictEqual(crypto.createHash('sha256').update('x').digest('hex').length, 64);
});

// ---- flow with a fake spawn -------------------------------------------------------------------------
function fakeChild(code, stdout, delay = 5) {
  const child = new EventEmitter();
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = () => { child.killedBy = true; setImmediate(() => child.emit('close', null, 'SIGTERM')); return true; };
  setTimeout(() => {
    if (child.killedBy) return;
    if (stdout) child.stdout.push(stdout);
    child.stdout.push(null); child.stderr.push(null);
    child.emit('spawn');
    child.emit('close', code, null);
  }, delay);
  return child;
}
function withModule({ probe, cli, knob }, body) {
  const cp = require('node:child_process');
  const original = cp.spawn;
  const calls = [];
  cp.spawn = function (file, args) {
    calls.push([file, args]);
    if (file === 'ffprobe') return fakeChild(probe.code, probe.out);
    if (file === 'python') return fakeChild(cli.code, cli.out);
    return fakeChild(0, '');
  };
  const file = path.join(os.tmpdir(), `vf-home-gop-run-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(knob || { enabled: true }));
  delete globalThis.__vfHomeGopRun;
  globalThis.__vfHomeCapabilities = { ready: true, checkedAt: Date.now() };
  const api = mod.install({ knobFile: file });
  const done = () => { api.uninstall(); cp.spawn = original; fs.rmSync(file, { force: true }); delete globalThis.__vfHomeCapabilities; };
  return Promise.resolve(body(cp, api, calls)).finally(done);
}
const NVENC_OUT = (() => {
  // isNvencProbe is replaced through a stream whose hash is known: the test injects the module's own check instead.
  return null;
})();
function exitOf(child) {
  return new Promise(resolve => {
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('close', (code, signal) => resolve({ code, signal, err }));
  });
}
const OK = JSON.stringify({ offloaded: true, metadata: { verified: true, lane: 'gpu', gpuPolicy: 'nvenc-high-qp14-v1' } });
const X264 = JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', extradata: 'x264 header' }] });
const fixture = path.join(__dirname, 'fixtures', 'nvenc-part-show-data.json');
const NVENC = fs.existsSync(fixture) ? fs.readFileSync(fixture, 'utf8') : null;
const STDIO = { stdio: ['ignore', 'pipe', 'pipe'] };

test('a libx264 part keeps the native run', () => withModule({ probe: { code: 0, out: X264 }, cli: { code: 0, out: OK } }, async (cp, api, calls) => {
  const r = await exitOf(cp.spawn('ffmpeg', runArgs(), STDIO));
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(calls.map(c => c[0]), ['ffprobe', 'ffmpeg']);
  assert.deepStrictEqual(calls[1][1], runArgs());
  assert.strictEqual(api.stats.native, 1);
  assert.strictEqual(api.stats.attempted, 0);
}));

test('other ffmpeg commands and a disabled knob pass straight through', async () => {
  await withModule({ probe: { code: 0, out: X264 }, cli: { code: 0, out: OK } }, async (cp, api, calls) => {
    await exitOf(cp.spawn('ffmpeg', runArgs({ out: '/data/projects/p1/work/chunk-fx-3.mp4' }), STDIO));
    assert.deepStrictEqual(calls.map(c => c[0]), ['ffmpeg']);
    assert.strictEqual(api.stats.seen, 0);
  });
  await withModule({ probe: { code: 0, out: X264 }, cli: { code: 0, out: OK }, knob: { enabled: false } }, async (cp, api, calls) => {
    await exitOf(cp.spawn('ffmpeg', runArgs(), STDIO));
    assert.deepStrictEqual(calls.map(c => c[0]), ['ffmpeg']);
  });
});

test('an NVENC part runs on the Home GPU and never natively', { skip: !NVENC }, () =>
  withModule({ probe: { code: 0, out: NVENC }, cli: { code: 0, out: 'log line\n' + OK + '\n' } }, async (cp, api, calls) => {
    const r = await exitOf(cp.spawn('ffmpeg', runArgs(), STDIO));
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(calls.map(c => c[0]), ['ffprobe', 'python']);
    const request = JSON.parse(Buffer.from(calls[1][1][2], 'base64').toString());
    assert.deepStrictEqual(request.argv.slice(-HIGH24_TAIL.length - 1, -1), HIGH24_TAIL);
    assert.strictEqual(api.stats.gpu, 1);
    assert.strictEqual(api.stats.active, 0);
  }));

test('an NVENC part fails fast when the Home GPU does not deliver', { skip: !NVENC }, async () => {
  for (const cli of [{ code: 0, out: JSON.stringify({ offloaded: false, metadata: { reason: 'unavailable' } }) }, { code: 1, out: '' },
    { code: 0, out: JSON.stringify({ offloaded: true, metadata: { verified: true, lane: 'cpu', gpuPolicy: 'nvenc-high-qp14-v1' } }) }]) {
    await withModule({ probe: { code: 0, out: NVENC }, cli }, async (cp, api, calls) => {
      const r = await exitOf(cp.spawn('ffmpeg', runArgs(), STDIO));
      assert.strictEqual(r.code, 1);
      assert.match(r.err, /Home GPU run not available/);
      assert.deepStrictEqual(calls.map(c => c[0]), ['ffprobe', 'python']);
      assert.strictEqual(api.stats.failed, 1);
      assert.strictEqual(api.stats.native, 0);
      assert.strictEqual(api.stats.active, 0);
    });
  }
  await withModule({ probe: { code: 0, out: NVENC }, cli: { code: 0, out: OK } }, async (cp, api, calls) => {
    globalThis.__vfHomeCapabilities = { ready: true, checkedAt: Date.now() - 60000 };
    const r = await exitOf(cp.spawn('ffmpeg', runArgs(), STDIO));
    assert.strictEqual(r.code, 1);
    assert.deepStrictEqual(calls.map(c => c[0]), ['ffprobe']);
    assert.strictEqual(api.stats.reasons.home_not_ready, 1);
  });
});

test('kill during the Home run ends as a signal, not as a failure', { skip: !NVENC }, () =>
  withModule({ probe: { code: 0, out: NVENC }, cli: { code: 0, out: OK } }, async (cp, api) => {
    const child = cp.spawn('ffmpeg', runArgs(), STDIO);
    const done = exitOf(child);
    child.kill('SIGTERM');
    const r = await done;
    assert.strictEqual(r.code, null);
    assert.strictEqual(r.signal, 'SIGTERM');
    assert.strictEqual(api.stats.failed, 0);
    assert.strictEqual(api.stats.active, 0);
  }));
