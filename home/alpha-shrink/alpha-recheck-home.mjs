// Recheck (2026-12-01): which verify() result does Home compute for an oversized alpha result, for the shrunk
// version as the live wrapper made it (8-bit alpha) and for a version that keeps the 16-bit alpha?
// The server computes the same verify() with its own ffmpeg (7.1.5) and discards the result when the two differ.
//   node alpha-recheck-home.mjs <motion-offload dir> <wrapper .mjs> <orig.mov> <out dir>
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const [motionDir, wrapperFile, orig, outDir] = process.argv.slice(2);
const alpha = await import(pathToFileURL(path.join(motionDir, 'alpha-worker.mjs')));
const wrapper = await import(pathToFileURL(wrapperFile));
const config = JSON.parse(await fs.readFile(path.join(motionDir, 'runtime.json'), 'utf8'));
const execFile = promisify(cp.execFile);
const probe = JSON.parse((await execFile(config.ffprobe, ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', orig], {maxBuffer: 1 << 20})).stdout);
const frames = Number(probe.streams[0].nb_read_frames);
const p = {duration: frames / 24};
console.log('frames', frames, '| ffmpeg', config.ffmpeg);
await fs.mkdir(outDir, {recursive: true});
const bits = wrapper.fitBitsPerMb(116 * 1024 * 1024, frames);
const variants = {
  'shrunk8.mov': wrapper.shrinkArgs({input: orig, output: path.join(outDir, 'shrunk8.mov'), bitsPerMb: bits}),
};
variants['shrunk16.mov'] = wrapper.shrinkArgs({input: orig, output: path.join(outDir, 'shrunk16.mov'), bitsPerMb: bits})
  .filter((arg, index, all) => !(arg === '-alpha_bits' || all[index - 1] === '-alpha_bits'));
for (const [name, args] of Object.entries(variants)) {
  const started = Date.now();
  await wrapper.runFfmpeg(config.ffmpeg, args);
  console.log(name, 'encoded in', ((Date.now() - started) / 1000).toFixed(1), 's, bits per MB', bits, '| args have alpha_bits:', args.includes('-alpha_bits'));
}
const out = {};
for (const [name, file] of [['orig.mov', orig], ['shrunk8.mov', path.join(outDir, 'shrunk8.mov')], ['shrunk16.mov', path.join(outDir, 'shrunk16.mov')]]) {
  const size = (await fs.stat(file)).size;
  try {
    out[name] = {size, probe: await alpha.verify(file, p, config.ffprobe, config.ffmpeg)};
  } catch (error) {
    out[name] = {size, error: String(error.message).slice(0, 200)};
  }
  console.log(name, (size / 1048576).toFixed(1), 'MB', JSON.stringify(out[name].probe ?? out[name].error));
}
await fs.writeFile(path.join(outDir, 'home-probes.json'), JSON.stringify({frames, duration: p.duration, out}, null, 1));
