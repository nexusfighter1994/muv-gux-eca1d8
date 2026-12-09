'use strict';
// Compares the single-pass commands of frame-batch.cjs with the commands in use, on real clips of the running system.
// The clips are only read (copied into this script's own temp dir, which it removes at the end).
// Usage: node frame-batch-check.cjs <frame-batch.cjs> [clips=8] [keep]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const M = require(process.argv[2]);
const maxFiles = Number(process.argv[3] || 8);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-framecheck-'));
const md5 = file => { try { return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex'); } catch (error) { return null; } };
function childCpu() { const f = fs.readFileSync('/proc/self/stat', 'utf8'); const r = f.slice(f.lastIndexOf(')') + 2).split(' '); return (Number(r[13]) + Number(r[14])) / 100; }
// The app's own thread injection (B6r in the bundle), one thread per process as configured.
function withThreads(e, t = 1) {
  if (!Array.isArray(e) || !e.includes('-i')) return e;
  const r = String(Math.max(1, Math.floor(Number(t) || 1))); const n = []; let o = false;
  for (let s = 0; s < e.length; s += 1) {
    const c = e[s]; if (c === '-threads') o = true;
    if (c === '-i' && s + 1 < e.length) { if (!o) n.push('-threads', r); n.push(c, e[s + 1]); s += 1; o = false; continue; }
    n.push(c);
  }
  const i = String(n[n.length - 1] ?? ''); if (!o && (i === '-' || !i.startsWith('-'))) n.splice(n.length - 1, 0, '-threads', r);
  const a = []; if (!e.includes('-filter_threads')) a.push('-filter_threads', r); if (!e.includes('-filter_complex_threads')) a.push('-filter_complex_threads', r);
  return [...a, ...n];
}
function ff(args) {
  const before = childCpu(); const t0 = Date.now();
  const res = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...withThreads(args)], { encoding: 'utf8', timeout: 180000 });
  return { ok: res.status === 0, cpu: childCpu() - before, wall: (Date.now() - t0) / 1000, err: String(res.stderr || '').trim().slice(-160) };
}
function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=width,height,r_frame_rate,codec_name', '-of', 'json', file], { encoding: 'utf8', timeout: 30000 });
  try { const j = JSON.parse(r.stdout); const s = (j.streams || [])[0] || {}; return { duration: Number(j.format.duration) || 0, w: s.width, h: s.height, fps: s.r_frame_rate, codec: s.codec_name }; } catch (error) { return { duration: 0 }; }
}
function keyframes(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8', timeout: 60000 });
  return String(r.stdout || '').split('\n').filter(Boolean).length;
}

const tail = ['-pix_fmt', 'yuvj420p', '-strict', 'unofficial'];
const scale = e => `scale=min(${e}\\,iw):min(${e}\\,ih):force_original_aspect_ratio=decrease`;
const W = 640, H = 360, layout = '0_0|640_0|1280_0|0_360|640_360|1280_360|0_720|640_720|1280_720';
const cellFilter = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`;

function listSamples() {
  const sh = cmd => String(spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 30000 }).stdout || '').split('\n').filter(Boolean);
  const shots = sh('ls /data/tmp/vidforge-video-search/*/shot-*.mp4 2>/dev/null | shuf -n ' + maxFiles);
  const sources = sh('ls /data/projects/*/chunks/chunk_*/segments/*.source-0.mp4 /data/projects/*/chunks/chunk_*/segments/*.ready-0.mp4 2>/dev/null | shuf -n ' + Math.max(2, Math.ceil(maxFiles / 2)));
  const out = [];
  for (const [kind, files] of [['shot', shots], ['source', sources]]) {
    files.forEach((file, k) => { const copy = path.join(tmp, `${kind}-${k}.mp4`); try { fs.copyFileSync(file, copy); out.push({ kind, copy }); } catch (error) { /* clip vanished meanwhile */ } });
  }
  return out;
}

const totals = { sheetsSame: 0, sheetsDiff: 0, sheetsBothNone: 0, framesSame: 0, framesDiff: 0, framesBothNone: 0, framesOnlyOne: 0,
  cpuSheetNow: 0, cpuSheetStock: 0, cpuSheetNew: 0, cpuVisionNow: 0, cpuVisionNew: 0, wallSheetNow: 0, wallSheetNew: 0, wallVisionNowMax: 0, wallVisionNew: 0 };
try {
  const samples = listSamples();
  console.log('clips: ' + samples.length + ' | module ' + M.VERSION);
  samples.forEach((sample, index) => {
    const info = probe(sample.copy); const d = info.duration;
    if (!(d > 0)) { console.log(index + ' ' + sample.kind + ': no duration, skipped'); return; }
    const kf = keyframes(sample.copy);
    // ---- contact sheet: nine cells
    const stamps9 = Array.from({ length: 9 }, (n, o) => d * (o + 0.5) / 9);
    const sheetStock = path.join(tmp, `s${index}-stock.jpg`), sheetNew = path.join(tmp, `s${index}-new.jpg`), sheetNow = path.join(tmp, `s${index}-now.jpg`);
    const stockFilter = [...stamps9.map((a, s) => `[${s}:v]trim=end_frame=1,setpts=PTS-STARTPTS,${cellFilter},setsar=1[cell${s}]`), `${stamps9.map((a, s) => `[cell${s}]`).join('')}xstack=inputs=9:layout=${layout}:fill=black[sheet]`].join(';');
    const a = ff([...stamps9.flatMap(s => ['-ss', s.toFixed(3), '-i', sample.copy]), '-filter_complex', stockFilter, '-map', '[sheet]', '-frames:v', '1', '-q:v', '4', ...tail, sheetStock]);
    const b = ff(M.sheetArgs(sample.copy, stamps9, { cellWidth: W, cellHeight: H, layout, tail, output: sheetNew }));
    // what runs today: nine seeked inputs -> nine JPEG cells, then a second run stacks them
    const cells = stamps9.map((_, k) => path.join(tmp, `s${index}-b${k}.jpg`));
    const batchArgs = []; for (const ts of stamps9) batchArgs.push('-ss', Number(ts).toFixed(3), '-i', sample.copy);
    stamps9.forEach((_, k) => batchArgs.push('-map', `${k}:v:0`, '-frames:v', '1', '-vf', cellFilter, '-q:v', '4', cells[k]));
    const c1 = ff(batchArgs);
    const c2 = ff([...cells.flatMap(file => ['-i', file]), '-filter_complex', `[0:v][1:v][2:v][3:v][4:v][5:v][6:v][7:v][8:v]xstack=inputs=9:layout=${layout}:fill=black[sheet]`, '-map', '[sheet]', '-frames:v', '1', '-q:v', '4', ...tail, sheetNow]);
    const ha = md5(sheetStock), hb = md5(sheetNew);
    const sheetVerdict = ha && hb ? (ha === hb ? 'same' : 'DIFF') : (!ha && !hb ? 'both none' : 'ONLY ' + (ha ? 'stock' : 'new'));
    if (sheetVerdict === 'same') totals.sheetsSame += 1; else if (sheetVerdict === 'both none') totals.sheetsBothNone += 1; else totals.sheetsDiff += 1;
    totals.cpuSheetStock += a.cpu; totals.cpuSheetNew += b.cpu; totals.cpuSheetNow += c1.cpu + c2.cpu; totals.wallSheetNow += c1.wall + c2.wall; totals.wallSheetNew += b.wall;
    // ---- vision frames: three pictures at 1920 (as seen in production), plus one timestamp past the end
    const stamps = [d * 0.5 / 3, d * 1.5 / 3, d * 2.5 / 3, d + 1];
    const options = ['-vf', scale(1920), '-q:v', '4', ...tail];
    const single = stamps.map((_, k) => path.join(tmp, `v${index}-old${k}.jpg`));
    const batch = stamps.map((_, k) => path.join(tmp, `v${index}-new${k}.jpg`));
    let cpuOld = 0; let wallOldMax = 0;
    stamps.forEach((p, k) => { const r = ff(['-ss', p.toFixed(3), '-i', sample.copy, '-frames:v', '1', ...options, single[k]]); cpuOld += r.cpu; wallOldMax = Math.max(wallOldMax, r.wall); });
    const n = ff(M.visionArgs(sample.copy, stamps, batch, options));
    const verdicts = stamps.map((_, k) => { const x = md5(single[k]), y = md5(batch[k]); const hasX = !!x && fs.statSync(single[k]).size > 0, hasY = !!y && fs.statSync(batch[k]).size > 0;
      if (hasX && hasY) return x === y ? 'same' : 'DIFF'; if (!hasX && !hasY) return 'none'; return hasX ? 'ONLY-old' : 'ONLY-new'; });
    for (const v of verdicts) { if (v === 'same') totals.framesSame += 1; else if (v === 'none') totals.framesBothNone += 1; else if (v === 'DIFF') totals.framesDiff += 1; else totals.framesOnlyOne += 1; }
    totals.cpuVisionNow += cpuOld; totals.cpuVisionNew += n.cpu; totals.wallVisionNowMax += wallOldMax; totals.wallVisionNew += n.wall;
    console.log(`${index} ${sample.kind} ${info.w}x${info.h} ${info.codec} ${d.toFixed(1)}s keyframes ${kf} | sheet ${sheetVerdict} cpu now ${(c1.cpu + c2.cpu).toFixed(2)} stock1 ${a.cpu.toFixed(2)} new ${b.cpu.toFixed(2)}${b.ok ? '' : ' NEW-ERR ' + b.err} | frames ${verdicts.join(',')} cpu now ${cpuOld.toFixed(2)} new ${n.cpu.toFixed(2)}${n.ok ? '' : ' NEW-ERR ' + n.err}`);
  });
  const r2 = v => Math.round(v * 100) / 100;
  console.log('TOTAL ' + JSON.stringify(Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, r2(v)]))));
} finally {
  if (process.argv[4] !== 'keep') {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const file of [__filename, process.argv[2]]) { if (file.startsWith('/tmp/')) { try { fs.rmSync(file, { force: true }); } catch (error) { /* stays in /tmp */ } } }
  }
}
