// Recheck (2026-12-01), run inside the vidforge container: the SERVER's own verify() (its copy of alpha-worker.mjs,
// its ffprobe/ffmpeg 7.1.5) on files that were shrunk on the Home PC. The server hook discards a Home result when
// this differs from the verify() result Home sent along.
//   node alpha-recheck-server.mjs <frames> <file> [<file> ...]      (removes the given files and itself at the end)
import fs from 'node:fs/promises';
const alpha = await import('/app/server/dist/vf-custom/home-graphics/motion-offload/alpha-worker.mjs');
const [frames, ...files] = process.argv.slice(2);
const p = {duration: Number(frames) / 24};
for (const file of files) {
  const size = (await fs.stat(file)).size;
  let text;
  try { text = JSON.stringify(await alpha.verify(file, p, 'ffprobe', 'ffmpeg')); }
  catch (error) { text = 'ERROR ' + String(error.message).slice(0, 300); }
  console.log(file.split('/').pop(), (size / 1048576).toFixed(1), 'MB', text);
}
for (const file of files) if (file.startsWith('/tmp/vf-alpha-recheck-')) await fs.rm(file, {force: true});
if (process.argv[1].startsWith('/tmp/vf-alpha-recheck-')) await fs.rm(process.argv[1], {force: true});
