'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const boost = require(
  fs.existsSync(path.join(__dirname, '..', 'node', 'vf-ffmpeg-boost.cjs'))
    ? path.join(__dirname, '..', 'node', 'vf-ffmpeg-boost.cjs')
    : '/app/server/dist/vf-custom/vf-ffmpeg-boost.cjs'
);

function buildP9sArgs(clips, { totalSec = 300, outPath = '/data/projects/demo/music/bed.m4a.1234.m4a', inputs = null } = {}) {
  const F9s = 'loudnorm=I=-16:LRA=3:TP=-3';
  const j1 = x => Math.round(x * 1e3) / 1e3;
  const inArgs = [];
  const chains = [];
  const labels = [];
  clips.forEach((d, p) => {
    inArgs.push('-threads', '1', '-i', inputs ? inputs[p] : `/data/music-library/track_${p}.mp3`);
    const h = j1(d.outSec - d.inSec);
    const m = Math.max(0, Math.round(d.atSec * 1e3));
    const fades = [];
    if (d.fadeIn > 0) fades.push(`afade=t=in:st=0:d=${j1(Math.min(d.fadeIn, h))}:curve=qsin`);
    if (d.fadeOut > 0) fades.push(`afade=t=out:st=${j1(Math.max(0, h - d.fadeOut))}:d=${j1(Math.min(d.fadeOut, h))}:curve=qsin`);
    chains.push(
      `[${p}:a]atrim=start=${d.inSec}:end=${d.outSec},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${d.gainDb}dB,${F9s},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${d.intensityDb ?? 0}dB${fades.length ? `,${fades.join(',')}` : ''},adelay=delays=${m}:all=1[c${p}]`
    );
    labels.push(`[c${p}]`);
  });
  const mix = `${labels.join('')}amix=inputs=${clips.length}:normalize=0:duration=longest:dropout_transition=0[sum]`;
  const fc = [...chains, mix, `[sum]apad=whole_dur=${j1(totalSec)},atrim=end=${j1(totalSec)}[bed]`].join(';');
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-filter_threads', '1', '-filter_complex_threads', '1',
    ...inArgs,
    '-filter_complex', fc,
    '-map', '[bed]', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-threads', '1', outPath,
  ];
}

test('Rewrite 1: Music bed 2-lane staggered concat + threads + preserves loudnorm', () => {
  const clips = [
    { inSec: 0, outSec: 100, atSec: 0, gainDb: -2.1, intensityDb: 0, fadeIn: 0.6, fadeOut: 4 },
    { inSec: 0, outSec: 100, atSec: 96, gainDb: -3.4, intensityDb: -1, fadeIn: 4, fadeOut: 4 },
    { inSec: 10, outSec: 110, atSec: 192, gainDb: -1.5, intensityDb: 0, fadeIn: 4, fadeOut: 4 },
    { inSec: 5, outSec: 85, atSec: 288, gainDb: -2.0, intensityDb: 0, fadeIn: 4, fadeOut: 4 },
  ];
  const orig = buildP9sArgs(clips, { totalSec: 368 });
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'musicBed');
  assert.equal(res.twoLane, true);
  assert.equal(res.args[res.args.indexOf('-filter_threads') + 1], '4');
  assert.equal(res.args[res.args.indexOf('-filter_complex_threads') + 1], '4');
  for (let i = 0; i < res.args.length - 1; i++) {
    if (res.args[i] === '-threads') assert.equal(res.args[i + 1], '2');
  }
  const fc = res.args[res.args.indexOf('-filter_complex') + 1];
  assert.ok(!fc.includes('adelay='), 'adelay should be replaced by concat gaps');
  assert.ok(fc.includes('loudnorm=I=-16:LRA=3:TP=-3'), 'loudnorm must be preserved verbatim');
  assert.ok(fc.includes('[lane0][lane1]amix=inputs=2:normalize=0:duration=longest:dropout_transition=0[sum]'));
  assert.ok(fc.includes('anullsrc=r=48000:cl=stereo,atrim=duration=92[g0]'));
  assert.ok(fc.includes('[c0][g0][c2]concat=n=3:v=0:a=1[lane0]'));
  assert.ok(fc.includes('anullsrc=r=48000:cl=stereo,atrim=duration=96[g1]'));
  assert.ok(fc.includes('anullsrc=r=48000:cl=stereo,atrim=duration=92[g2]'));
  assert.ok(fc.includes('[g1][c1][g2][c3]concat=n=4:v=0:a=1[lane1]'));
});

test('Rewrite 1 fail-closed: 3-way overlap keeps original amix graph but boosts threads', () => {
  const clips = [
    { inSec: 0, outSec: 50, atSec: 0, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 50, atSec: 10, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 50, atSec: 20, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 50, atSec: 60, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
  ];
  const orig = buildP9sArgs(clips, { totalSec: 110 });
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'musicBed');
  assert.equal(res.twoLane, false);
  assert.equal(res.args[res.args.indexOf('-filter_complex') + 1], orig[orig.indexOf('-filter_complex') + 1]);
  assert.equal(res.args[res.args.indexOf('-filter_threads') + 1], '4');
  assert.equal(res.args[res.args.indexOf('-threads') + 1], '2');
});

test('Rewrite 1 fail-closed: unknown filtergraph syntax keeps original amix graph, boosts threads', () => {
  const clips = [
    { inSec: 0, outSec: 20, atSec: 0, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 20, atSec: 18, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 20, atSec: 36, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 20, atSec: 54, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
  ];
  const orig = buildP9sArgs(clips, { totalSec: 80 });
  const fcIdx = orig.indexOf('-filter_complex');
  orig[fcIdx + 1] = orig[fcIdx + 1].replace('atrim=start=0', 'asplit=2[x][y];[x]atrim=start=0');
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'musicBed');
  assert.equal(res.twoLane, false);
  assert.equal(res.args[fcIdx + 1], orig[fcIdx + 1]);
});

test('Rewrite 1 ignores amix with < 4 inputs', () => {
  const clips = [
    { inSec: 0, outSec: 20, atSec: 0, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 20, atSec: 18, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
    { inSec: 0, outSec: 20, atSec: 36, gainDb: -2, intensityDb: 0, fadeIn: 1, fadeOut: 1 },
  ];
  const orig = buildP9sArgs(clips, { totalSec: 60 });
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'passThrough');
  assert.equal(res.args, orig);
});

test('Rewrite 2: Final Music Mux (*.music-*.mp4 with -c:v copy) raises threads 1->4', () => {
  const orig = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-filter_threads', '1', '-filter_complex_threads', '1',
    '-threads', '1', '-i', '/data/projects/demo/demo.mp4',
    '-threads', '1', '-i', '/data/projects/demo/audio/voice.m4a',
    '-threads', '1', '-i', '/data/projects/demo/music/bed.m4a',
    '-filter_complex', '[1:a][2:a]amix=inputs=2[out]',
    '-map', '0:v:0', '-c:v', 'copy', '-map', '[out]', '-c:a', 'aac', '-b:a', '256k',
    '-threads', '1', '/data/projects/demo/demo.mp4.music-be966057.mp4.e7dba058.mp4',
  ];
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'musicMux');
  assert.equal(res.args[res.args.indexOf('-filter_threads') + 1], '4');
  assert.equal(res.args[res.args.indexOf('-filter_complex_threads') + 1], '4');
  for (let i = 0; i < res.args.length - 1; i++) {
    if (res.args[i] === '-threads') assert.equal(res.args[i + 1], '4');
  }
});

test('Rewrite 3: Experimental Transitions Bake (/transition-work/<uuid>/chunk-*.mp4)', () => {
  const orig = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-filter_threads', '1', '-filter_complex_threads', '1',
    '-threads', '1', '-i', '/data/projects/demo/chunks/chunk_12.mp4',
    '-threads', '1', '-i', '/app/assets/transitions/flare.mov',
    '-filter_complex', '[0:v][1:v]overlay[base1]',
    '-map', '[base1]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-g', '48', '-flags', '+cgop',
    '-video_track_timescale', '90000', '-colorspace', 'bt709', '-color_primaries', 'bt709',
    '-color_trc', 'bt709', '-color_range', 'tv', '-frames:v', '720',
    '-threads', '1', '/data/projects/demo/transition-work/9a8b7c6d/chunk-12.mp4',
  ];
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'transitions');
  assert.equal(res.args[res.args.indexOf('-preset') + 1], 'veryfast');
  assert.equal(res.args[res.args.indexOf('-crf') + 1], '18');
  assert.equal(res.args[res.args.indexOf('-g') + 1], '48');
  assert.equal(res.args[res.args.indexOf('-flags') + 1], '+cgop');
  assert.equal(res.args[res.args.indexOf('-video_track_timescale') + 1], '90000');
  assert.equal(res.args[res.args.indexOf('-frames:v') + 1], '720');
  assert.equal(res.args[res.args.indexOf('-colorspace') + 1], 'bt709');
  assert.equal(res.args[res.args.indexOf('-filter_threads') + 1], '2');
  assert.equal(res.args[res.args.indexOf('-filter_complex_threads') + 1], '2');
  assert.equal(res.args[res.args.indexOf('-i') - 1], '1');
  assert.equal(res.args[res.args.length - 2], '2');

  const remux = ['-y', '-i', '/data/projects/demo/transition-work/9a8b7c6d/chunk-12.mp4.video.mp4', '-i', 'in.mp4', '-c', 'copy', '/data/projects/demo/transition-work/9a8b7c6d/chunk-12.mp4'];
  assert.equal(boost.rewriteFfmpegArgs(remux, boost.DEFAULTS).kind, 'passThrough');
});

test('Rewrite 4: VPS-local Segment Fallback (segment_*.part.mp4 with -c:v libx264 and no -preset)', () => {
  const orig = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-filter_threads', '1', '-filter_complex_threads', '1',
    '-threads', '1', '-i', '/data/projects/demo/chunks/chunk_3/segments/segment_2.part.mp4.source-0.mp4',
    '-vf', 'scale=1920:1080', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
    '-threads', '1', '/data/projects/demo/chunks/chunk_3/segments/segment_2.part.mp4',
  ];
  const res = boost.rewriteFfmpegArgs(orig, boost.DEFAULTS);
  assert.equal(res.kind, 'segmentFallback');
  const idx = res.args.indexOf('libx264');
  assert.equal(res.args[idx + 1], '-preset');
  assert.equal(res.args[idx + 2], 'veryfast');

  const alreadyHasPreset = orig.slice();
  alreadyHasPreset.splice(alreadyHasPreset.indexOf('libx264') + 1, 0, '-preset', 'fast');
  const res2 = boost.rewriteFfmpegArgs(alreadyHasPreset, boost.DEFAULTS);
  assert.equal(res2.kind, 'passThrough');
  assert.equal(res2.args, alreadyHasPreset);
});

test('Untouched: chunk-fx, chunk-layers, enabled:false, and clean uninstall', () => {
  const chunkFx = ['-y', '-hide_banner', '-loglevel', 'error', '-i', 'in.mp4', '-c:v', 'libx264', '-preset', 'medium', '/data/projects/demo/chunks/chunk-fx-4.mp4'];
  const chunkLayers = ['-y', '-hide_banner', '-loglevel', 'error', '-i', 'in.mp4', '-c:v', 'libx264', '/data/projects/demo/chunks/chunk-layers-4.mp4'];
  assert.equal(boost.rewriteFfmpegArgs(chunkFx, boost.DEFAULTS).kind, 'passThrough');
  assert.equal(boost.rewriteFfmpegArgs(chunkLayers, boost.DEFAULTS).kind, 'passThrough');

  const tmpKnob = path.join(os.tmpdir(), `vf-boost-knob-${process.pid}.json`);
  fs.writeFileSync(tmpKnob, JSON.stringify({ ...boost.DEFAULTS, enabled: false }));
  const seen = [];
  const fakeProxy = {
    spawn(file, args, opts) { seen.push({ file, args, opts }); return { ok: true }; },
  };
  let fakeNow = 10000;
  const api = boost.install({ knobFile: tmpKnob, targetProxy: fakeProxy, now: () => fakeNow });
  try {
    const segArgs = ['-i', 'in.mp4', '-c:v', 'libx264', '/data/projects/demo/chunks/chunk_1/segments/segment_1.part.mp4'];
    fakeProxy.spawn('ffmpeg', segArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(api.stats.segmentFallback, 0);
    assert.equal(api.stats.passThrough, 1);
    assert.equal(seen[0].args, segArgs);

    fs.writeFileSync(tmpKnob, JSON.stringify({ ...boost.DEFAULTS, enabled: true }));
    fakeNow += 5001;
    fakeProxy.spawn('ffmpeg', segArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(api.stats.segmentFallback, 1);
    assert.ok(seen[1].args.includes('-preset'));
    assert.ok(seen[1].args.includes('veryfast'));

    fakeProxy.spawn('ffprobe', ['-v', 'error', 'x.mp4'], {});
    assert.equal(seen[2].file, 'ffprobe');
  } finally {
    api.uninstall();
    fs.rmSync(tmpKnob, { force: true });
  }
  assert.equal(fakeProxy.spawn.__vfFfmpegBoostOrig, undefined, 'uninstall must restore original proxy.spawn');
});

test('Real ffmpeg 2-lane vs adelay equivalence check (4 synthetic clips + loudnorm)', (t) => {
  try {
    cp.execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg not installed on this runtime');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-boost-eq-'));
  try {
    const libDir = path.join(tmp, 'data', 'music-library');
    const outDir = path.join(tmp, 'music');
    fs.mkdirSync(libDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const freqs = [220, 330, 440, 550];
    const inputs = freqs.map((f, i) => {
      const p = path.join(libDir, `t${i}.wav`);
      cp.execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=4`, '-ac', '2', p]);
      return p;
    });

    const clips = [
      { inSec: 0, outSec: 2.5, atSec: 0, gainDb: -2, intensityDb: 0, fadeIn: 0.3, fadeOut: 0.5 },
      { inSec: 0.5, outSec: 3.0, atSec: 2.0, gainDb: -3, intensityDb: -1, fadeIn: 0.5, fadeOut: 0.5 },
      { inSec: 0.2, outSec: 2.7, atSec: 4.0, gainDb: -1, intensityDb: 0, fadeIn: 0.5, fadeOut: 0.5 },
      { inSec: 0.1, outSec: 2.6, atSec: 6.0, gainDb: -2, intensityDb: 0, fadeIn: 0.5, fadeOut: 0.4 },
    ];
    const origOut = path.join(outDir, 'bed.m4a.orig.m4a');
    const boostOut = path.join(outDir, 'bed.m4a.boost.m4a');

    const origArgs = buildP9sArgs(clips, { totalSec: 9, outPath: origOut, inputs });
    const rewritten = boost.rewriteFfmpegArgs(origArgs, boost.DEFAULTS);
    assert.equal(rewritten.kind, 'musicBed');
    assert.equal(rewritten.twoLane, true);
    const boostArgs = rewritten.args.slice();
    boostArgs[boostArgs.length - 1] = boostOut;

    cp.execFileSync('ffmpeg', origArgs, { stdio: 'pipe' });
    cp.execFileSync('ffmpeg', boostArgs, { stdio: 'pipe' });

    const probeOrig = JSON.parse(cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=sample_rate,channels,codec_name', '-of', 'json', origOut], { encoding: 'utf8' }));
    const probeBoost = JSON.parse(cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=sample_rate,channels,codec_name', '-of', 'json', boostOut], { encoding: 'utf8' }));

    assert.equal(probeBoost.streams[0].codec_name, 'aac');
    assert.equal(Number(probeBoost.streams[0].sample_rate), 48000);
    assert.equal(Number(probeBoost.streams[0].channels), 2);
    assert.ok(Math.abs(Number(probeOrig.format.duration) - 9.0) < 0.05);
    assert.ok(Math.abs(Number(probeBoost.format.duration) - 9.0) < 0.05);

    const pcmOrig = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', origOut, '-f', 'f32le', '-ar', '48000', '-ac', '2', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
    const pcmBoost = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', boostOut, '-f', 'f32le', '-ar', '48000', '-ac', '2', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
    assert.equal(pcmOrig.length, pcmBoost.length, 'PCM byte length must match exactly');
    const f1 = new Float32Array(pcmOrig.buffer, pcmOrig.byteOffset, pcmOrig.byteLength / 4);
    const f2 = new Float32Array(pcmBoost.buffer, pcmBoost.byteOffset, pcmBoost.byteLength / 4);
    let sumSq = 0;
    for (let i = 0; i < f1.length; i++) {
      const d = f1[i] - f2[i];
      sumSq += d * d;
    }
    const rmsDiff = Math.sqrt(sumSq / f1.length);
    assert.ok(rmsDiff < 1e-4, `Expected near-identical PCM (rmsDiff=${rmsDiff})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
