import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export async function inspectArtifact(file, params, { strict = false, signal } = {}) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 100 || stat.size > 512 * 1024 * 1024) throw Error('Invalid render artifact');
  const { stdout } = await exec('ffprobe', ['-v','error','-show_entries',
    'stream=codec_name,width,height,r_frame_rate,nb_frames:format=duration','-of','json',file],
  { timeout:10000, maxBuffer:16384, windowsHide:true, signal });
  const probe = JSON.parse(stdout), v = probe.streams?.[0];
  const [n,d] = String(v?.r_frame_rate).split('/').map(Number);
  if (v?.codec_name !== 'h264' || v.width !== params.width || v.height !== params.height
      || Math.abs(n/d-params.fps)>0.001 || Number(v.nb_frames)!==params.frames
      || Math.abs(Number(probe.format.duration)-params.frames/params.fps)>2/params.fps) throw Error('Render timing/codec mismatch');
  if (strict) await exec('ffmpeg',['-v','error','-xerror','-err_detect','explode','-i',file,'-f','null','-'],
    { timeout:10000, maxBuffer:16384, windowsHide:true, signal });
  const bytes = await fs.readFile(file, { signal });
  return { outputPath:file, fileSize:bytes.length, sha256:crypto.createHash('sha256').update(bytes).digest('hex'), probe };
}
