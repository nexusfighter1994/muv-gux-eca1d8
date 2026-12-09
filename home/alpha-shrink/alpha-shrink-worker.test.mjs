// Run with: node alpha-shrink-worker.test.mjs   (module path: VF_ALPHA_SHRINK_MODULE or ./alpha-shrink-worker.mjs)
// The encode settings themselves were compared with real oversized results on the Home PC (01.12.2026: 240 / 156 /
// 147 MB -> 70 / 44 / 93 MB, picture as seen SSIM 0.9992-0.9996). These tests cover the decisions around the encode.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const M = await import(process.env.VF_ALPHA_SHRINK_MODULE ? pathToFileURL(process.env.VF_ALPHA_SHRINK_MODULE) : new URL('./alpha-shrink-worker.mjs', import.meta.url));
const MB = 1024 * 1024;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha-shrink-'));
test.after(() => fs.rm(root, {recursive: true, force: true}));
let n = 0;
async function movie(bytes) { const file = path.join(root, `result-${++n}.mov`); await fs.writeFile(file, Buffer.alloc(bytes, 1)); return file; }
// A stand-in encoder: writes an output whose size depends on the bit budget it is given.
const encoder = sizeFor => async (ffmpeg, args) => {
  const bits = Number(args[args.indexOf('-bits_per_mb') + 1]);
  encoder.calls.push({ffmpeg, bits, args});
  await fs.writeFile(args[args.length - 1], Buffer.alloc(sizeFor(bits, encoder.calls.length), 2));
};
encoder.calls = [];

test('bit budget: fits the byte budget over all frames, inside its bounds', () => {
  assert.strictEqual(M.fitBitsPerMb(116 * MB, 360), Math.floor(116 * MB * 8 / (360 * 8160)));     // 331
  assert.strictEqual(M.fitBitsPerMb(116 * MB, 101), 1180);
  assert.strictEqual(M.fitBitsPerMb(116 * MB, 10), M.MAX_BITS);
  assert.strictEqual(M.fitBitsPerMb(1 * MB, 360), M.MIN_BITS);
  assert.strictEqual(M.fitBitsPerMb(0, 100), M.MIN_BITS);
  assert.strictEqual(M.fitBitsPerMb(116 * MB, 0), M.MIN_BITS);
});

test('encode command keeps the contract format and only sets alpha bits and the bit budget', () => {
  const args = M.shrinkArgs({input: 'in.mov', output: 'out.mov', bitsPerMb: 900});
  assert.deepStrictEqual(args, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '3', '-i', 'in.mov',
    '-map', '0:v:0', '-an', '-sn', '-dn', '-r', '24', '-c:v', 'prores_ks', '-profile:v', '4444', '-vendor', 'apl0',
    '-pix_fmt', 'yuva444p10le', '-alpha_bits', '8', '-bits_per_mb', '900', '-video_track_timescale', '12288', '-threads', '3', 'out.mov']);
});

test('a result under the limit is not touched', async () => {
  encoder.calls = [];
  const file = await movie(3 * MB); const before = await fs.readFile(file);
  const outcome = await M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 100, run: encoder(() => MB)});
  assert.deepStrictEqual(outcome, {changed: false, before: 3 * MB});
  assert.strictEqual(encoder.calls.length, 0);
  assert.ok(before.equals(await fs.readFile(file)));
});

test('an oversized result is replaced by the smaller encode; no temp file is left', async () => {
  encoder.calls = [];
  const file = await movie(6 * MB);
  const outcome = await M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 100, run: encoder(() => 2 * MB)});
  assert.strictEqual(outcome.changed, true);
  assert.deepStrictEqual([outcome.before, outcome.after, outcome.passes.length], [6 * MB, 2 * MB, 1]);
  assert.strictEqual((await fs.stat(file)).size, 2 * MB);
  assert.strictEqual((await fs.readFile(file))[0], 2, 'the file now holds the new encode');
  assert.strictEqual(encoder.calls[0].bits, M.fitBitsPerMb(3 * MB, 100));
  assert.deepStrictEqual((await fs.readdir(root)).filter(name => name.includes('.shrink.')), []);
});

test('a first encode that is still too large is tried again with a smaller budget', async () => {
  encoder.calls = [];
  const file = await movie(40 * MB);
  // first pass 5 MB (over the 4 MB limit), second pass 2 MB
  const outcome = await M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 10, run: encoder((bits, call) => call === 1 ? 5 * MB : 2 * MB)});
  assert.strictEqual(outcome.changed, true);
  assert.strictEqual(outcome.passes.length, 2);
  assert.ok(encoder.calls[1].bits < encoder.calls[0].bits, 'second budget is smaller');
  assert.strictEqual((await fs.stat(file)).size, 2 * MB);
});

test('when nothing fits, the original stays and the caller is told', async () => {
  encoder.calls = [];
  const file = await movie(9 * MB); const before = await fs.readFile(file);
  const outcome = await M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 100, run: encoder(() => 8 * MB)});
  assert.strictEqual(outcome.changed, false);
  assert.strictEqual(outcome.reason, 'still over the limit');
  assert.ok(outcome.passes.length >= 1 && outcome.passes.length <= M.MAX_PASSES);
  assert.ok(before.equals(await fs.readFile(file)), 'original untouched');
  assert.deepStrictEqual((await fs.readdir(root)).filter(name => name.includes('.shrink.')), []);
});

test('a failing encode leaves the original and no temp file, and reports the error', async () => {
  const file = await movie(9 * MB); const before = await fs.readFile(file);
  const failing = async (ffmpeg, args) => { await fs.writeFile(args[args.length - 1], 'partial'); throw Error('shrink encode failed: boom'); };
  await assert.rejects(() => M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 100, run: failing}), /boom/);
  assert.ok(before.equals(await fs.readFile(file)));
  assert.deepStrictEqual((await fs.readdir(root)).filter(name => name.includes('.shrink.')), []);
});

test('an empty encode output is not accepted', async () => {
  encoder.calls = [];
  const file = await movie(9 * MB);
  const outcome = await M.shrinkIfOversized(file, {ffmpeg: 'ff', limitBytes: 4 * MB, targetBytes: 3 * MB, frames: 100, run: encoder(() => 0)});
  assert.strictEqual(outcome.changed, false);
  assert.strictEqual((await fs.stat(file)).size, 9 * MB);
});

test('switch file: on only with "enabled": true; the target stays inside 32-124 MB', async () => {
  const knob = path.join(root, 'alpha-shrink.json');
  assert.deepStrictEqual(await M.readKnob(knob), {enabled: false});
  await fs.writeFile(knob, '{"enabled": false}'); assert.deepStrictEqual(await M.readKnob(knob), {enabled: false});
  await fs.writeFile(knob, 'not json'); assert.deepStrictEqual(await M.readKnob(knob), {enabled: false});
  await fs.writeFile(knob, '{"enabled": true}'); assert.deepStrictEqual(await M.readKnob(knob), {enabled: true, targetMb: 116});
  await fs.writeFile(knob, '{"enabled": true, "targetMb": 100}'); assert.deepStrictEqual(await M.readKnob(knob), {enabled: true, targetMb: 100});
  await fs.writeFile(knob, '{"enabled": true, "targetMb": 500}'); assert.deepStrictEqual(await M.readKnob(knob), {enabled: true, targetMb: 116});
});

test('the real encoder call: a missing program is reported, an abort stops it', async () => {
  await assert.rejects(() => M.runFfmpeg(path.join(root, 'no-such-ffmpeg'), ['-version']));
  const controller = new AbortController(); controller.abort(Error('deadline'));
  await assert.rejects(() => M.runFfmpeg(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], controller.signal), /deadline/);
});

test('render priority switch: normal only with "animation": "normal", below normal otherwise', async () => {
  const knob = path.join(root, 'motion-render-priority.json');
  assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, '{"animation": "normal"}'); assert.strictEqual(await M.renderPriority(knob), 'normal');
  await fs.writeFile(knob, '{"animation": "below_normal"}'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, '{"animation": "high"}'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
  await fs.writeFile(knob, 'not json'); assert.strictEqual(await M.renderPriority(knob), 'below_normal');
});
