'use strict';
// Run with: node tests/frame-batch.test.cjs
// The commands themselves were compared with the ones in use on real clips (frame-batch-check.cjs, 30.11.2026:
// 12 sheets and 36 pictures byte-identical). These tests cover the wrappers' decisions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const M = require(process.env.VF_FRAME_BATCH_MODULE || path.join(__dirname, '..', 'node', 'frame-batch.cjs'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-batch-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
const outputsOf = args => args.filter((a, i) => i > 0 && /\.jpg$/.test(a));
let ids = 0;
const uuid = () => 'id' + (++ids);

test('vision command: one input at the earliest timestamp, one output per timestamp with its offset', () => {
  const args = M.visionArgs('/c/a.mp4', [3.4567, 1.2, 1.2], ['o0', 'o1', 'o2'], ['-q:v', '4']);
  assert.deepStrictEqual(args, ['-ss', '1.200', '-i', '/c/a.mp4',
    '-map', '0:v:0', '-ss', '2.257', '-frames:v', '1', '-q:v', '4', '-threads', '1', 'o0',
    '-map', '0:v:0', '-frames:v', '1', '-q:v', '4', '-threads', '1', 'o1',
    '-map', '0:v:0', '-frames:v', '1', '-q:v', '4', '-threads', '1', 'o2']);
  assert.strictEqual(args.filter(a => a === '-i').length, 1);
  assert.throws(() => M.visionArgs('/c/a.mp4', [1], [], []));
  assert.deepStrictEqual(M.offsets(['x', -2, 0.0004]), { base: 0, deltas: [0, 0, 0] });
});

test('sheet command: one input, every cell picked from the one stream, stacked in the same run', () => {
  const args = M.sheetArgs('/c/a.mp4', [0.25, 0.75], { cellWidth: 640, cellHeight: 360, layout: 'L', tail: ['-pix_fmt', 'yuvj420p'], output: '/o/s.jpg' });
  assert.deepStrictEqual(args.slice(0, 4), ['-ss', '0.250', '-i', '/c/a.mp4']);
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.ok(graph.startsWith('[0:v]split=2[pick0][pick1];[pick0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=640:360:'));
  assert.ok(graph.includes('[pick1]trim=start=0.500,trim=end_frame=1,setpts=PTS-STARTPTS,'));
  assert.ok(graph.endsWith('[cell0][cell1]xstack=inputs=2:layout=L:fill=black[sheet]'));
  assert.deepStrictEqual(args.slice(-9), ['-map', '[sheet]', '-frames:v', '1', '-q:v', '4', '-pix_fmt', 'yuvj420p', '/o/s.jpg']);
});

function visionHarness({ write = () => true, fail = false } = {}) {
  const calls = { run: [], stock: [] };
  const state = M.createState();
  const run = async args => { calls.run.push(args); if (fail) throw new Error('ffmpeg exited 1'); outputsOf(args).forEach((file, k) => { if (write(k)) fs.writeFileSync(file, 'jpeg' + k); }); };
  const stock = async function (source, stamps, options) { calls.stock.push([source, stamps, options]); if (stock.throwCode) { const e = new Error('none'); e.code = stock.throwCode; throw e; }
    return stamps.map(t => ({ timestampSec: t, dataUrl: 'stock:' + t })); };
  const wrapped = M.wrapVision(stock, { run, scaleFilter: e => 'scale=' + e, tail: ['-pix_fmt', 'yuvj420p'], fs, uuid, missingCode: 'NO_FRAME', state });
  return { wrapped, calls, state, stock };
}
const clip = name => { const file = path.join(root, name); fs.writeFileSync(file, 'x'); return file; };

test('vision: all pictures from one run, in order, files removed', async () => {
  const h = visionHarness(); const source = clip('a.mp4');
  const frames = await h.wrapped(source, [1, 2, 3], { maxEdge: 1920 });
  assert.strictEqual(h.calls.run.length, 1); assert.strictEqual(h.calls.stock.length, 0);
  assert.ok(h.calls.run[0].includes('scale=1920'));
  assert.deepStrictEqual(frames.map(f => f.timestampSec), [1, 2, 3]);
  assert.strictEqual(frames[1].dataUrl, 'data:image/jpeg;base64,' + Buffer.from('jpeg1').toString('base64'));
  assert.deepStrictEqual(fs.readdirSync(root).filter(n => n.includes('.frame-')), []);
  assert.deepStrictEqual([h.state.stats.visionSingle, h.state.stats.visionFrames], [1, 3]);
});

test('vision: default edge 640; a single timestamp, a non-mp4 path and "off" go to the app untouched', async () => {
  const h = visionHarness(); const source = clip('b.mp4');
  await h.wrapped(source, [1, 2]);
  assert.ok(h.calls.run[0].includes('scale=640'));
  await h.wrapped(source, [1]); await h.wrapped(path.join(root, 'c.mov'), [1, 2]);
  h.state.enabled.vision = false; await h.wrapped(source, [1, 2]);
  assert.strictEqual(h.calls.stock.length, 3); assert.strictEqual(h.calls.run.length, 1);
});

test('vision: a timestamp without a picture is fetched the old way; "none" from the app for it is not an error', async () => {
  const h = visionHarness({ write: k => k !== 2 }); const source = clip('d.mp4');
  const frames = await h.wrapped(source, [1, 2, 9], {});
  assert.deepStrictEqual(h.calls.stock.map(c => c[1]), [[9]]);
  assert.deepStrictEqual(frames.map(f => f.timestampSec), [1, 2, 9]);
  h.stock.throwCode = 'NO_FRAME';
  assert.deepStrictEqual((await h.wrapped(source, [1, 2, 9], {})).map(f => f.timestampSec), [1, 2]);
  h.stock.throwCode = 'OTHER';
  await assert.rejects(() => h.wrapped(source, [1, 2, 9], {}), e => e.code === 'OTHER');
  assert.strictEqual(h.state.stats.visionPartial, 3);
});

test('vision: no picture at all or a failed run hands the whole call to the app; ten failures in a row switch it off', async () => {
  const none = visionHarness({ write: () => false }); const source = clip('e.mp4');
  await none.wrapped(source, [1, 2], {});
  assert.deepStrictEqual([none.calls.stock.length, none.state.stats.visionEmpty], [1, 1]);
  const bad = visionHarness({ fail: true });
  for (let i = 0; i < 10; i += 1) await bad.wrapped(source, [1, 2], {});
  assert.strictEqual(bad.state.enabled.vision, false); assert.strictEqual(bad.calls.stock.length, 10);
  await bad.wrapped(source, [1, 2], {});
  assert.strictEqual(bad.calls.run.length, 10, 'no further runs after it switched itself off');
  assert.deepStrictEqual(fs.readdirSync(root).filter(n => n.includes('.frame-')), []);
});

function sheetHarness({ ok = true } = {}) {
  const calls = { run: [], previous: [] };
  const state = M.createState(); const gate = M.createGate(2);
  const run = async args => { calls.run.push(args); if (ok === 'throw') throw new Error('ffmpeg exited 1'); if (ok) fs.writeFileSync(args[args.length - 1], 'sheet'); };
  const previous = async function (...args) { calls.previous.push(args); return { dataUrl: 'old', usableCount: 9 }; };
  const tmp = { tmpdir: () => root };
  const wrapped = M.wrapSheet(previous, { run, times: d => [d * 0.25, d * 0.75], cellWidth: () => 640, cellHeight: () => 360, layout: () => 'L', tail: [], fs, os: tmp, path, uuid, gate, state });
  return { wrapped, calls, state, gate };
}

test('sheet: one run gives the sheet with the app\'s result shape; its folder is removed', async () => {
  const h = sheetHarness();
  const sheet = await h.wrapped('/c/shot-1.mp4', 4);
  assert.strictEqual(h.calls.run.length, 1); assert.strictEqual(h.calls.previous.length, 0);
  assert.deepStrictEqual({ ...sheet, cells: undefined }, { dataUrl: 'data:image/jpeg;base64,' + Buffer.from('sheet').toString('base64'), width: 1920, height: 1080,
    cellWidth: 640, cellHeight: 360, columns: 3, rows: 3, usableCount: 2, cells: undefined });
  assert.deepStrictEqual(sheet.cells, [{ index: 1, timestampSec: 1, usable: true, placeholder: false }, { index: 2, timestampSec: 3, usable: true, placeholder: false }]);
  assert.strictEqual(fs.existsSync(path.join(root, 'vidforge-contact-sheets')) ? fs.readdirSync(path.join(root, 'vidforge-contact-sheets')).length : 0, 0);
});

test('sheet: no sheet or a failed run goes to the previous path; calls with options and "off" are passed on', async () => {
  const none = sheetHarness({ ok: false });
  assert.strictEqual((await none.wrapped('/c/shot-1.mp4', 4)).dataUrl, 'old');
  const bad = sheetHarness({ ok: 'throw' });
  for (let i = 0; i < 10; i += 1) await bad.wrapped('/c/shot-1.mp4', 4);
  assert.strictEqual(bad.state.enabled.sheet, false); assert.strictEqual(bad.state.stats.sheetFallback, 10);
  assert.strictEqual(bad.gate.active(), 0, 'the gate is free after failures');
  const h = sheetHarness();
  await h.wrapped('/c/shot-1.mp4', 4, { extractFrame: () => {} });
  h.state.enabled.sheet = false; await h.wrapped('/c/shot-1.mp4', 4);
  assert.deepStrictEqual([h.calls.run.length, h.calls.previous.length], [0, 2]);
});

test('long spans go the old way: one pass would decode everything in between', async () => {
  const h = visionHarness(); const source = clip('long.mp4');
  await h.wrapped(source, [5, 300, 590], {});
  assert.deepStrictEqual([h.calls.run.length, h.calls.stock.length, h.state.stats.visionLong], [0, 1, 1]);
  await h.wrapped(source, [5, 15, 24.9], {});
  assert.strictEqual(h.calls.run.length, 1);
  const s = sheetHarness();
  await s.wrapped('/c/shot-1.mp4', 200);          // stamps 50 and 150: span 100 s
  assert.deepStrictEqual([s.calls.run.length, s.calls.previous.length, s.state.stats.sheetLong], [0, 1, 1]);
  assert.strictEqual(M.span([2, 10.5, 4]), 8.5);
});

test('gate: never more than its limit at once', async () => {
  const gate = M.createGate(2); let running = 0; let peak = 0;
  await Promise.all(Array.from({ length: 9 }, async () => { await gate.acquire(); running += 1; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 5)); running -= 1; gate.release(); }));
  assert.strictEqual(peak, 2); assert.strictEqual(gate.active(), 0); assert.ok(gate.stats.waits >= 7);
});
