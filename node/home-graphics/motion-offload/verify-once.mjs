// verify-once-v1 (2026-12-21, owner: "irgendwo muss noch speed bzw effizienz rauszuholen sein"). Server side only.
// Same contract as verify() in worker.mjs, but ONE full decode instead of two: worker.mjs decodes every finished Home
// clip with `ffprobe -count_frames` and then again with `ffmpeg -xerror -f null`. On the full server that was 10.7 s +
// 12.8 s per camera clip (1.8 + 2.1 cpu-s) while Home was long done and the clip kept its Home slot.
// verifyOnce: ffprobe reads only the stream header, ffmpeg -xerror decodes once and also counts the frames.
// verifyReceived (used by hook.mjs): the Home PC decoded and counted the clip before it sent it (worker.mjs verify(),
// native-camera/camera_worker.py) and hook.mjs compared the SHA-256, so the bytes here ARE the checked ones. The server
// reads the header (same contract, frame count of the MP4 index) and fully decodes only every 20th clip as a sample.
// Knob /data/runtime/vf-home-clip-verify.json {"fullEvery": N}: 1 = always decode, 0 = never, missing = 20.
// worker.mjs stays as it is: its hash belongs to the runtime contract of the Home PC.
import fs from 'node:fs/promises';
import cp from 'node:child_process';
import {promisify} from 'node:util';
const execFile=promisify(cp.execFile);
export function decodedFrames(progress){
  if(!/^progress=end\s*$/m.test(progress))return NaN;
  const all=[...progress.matchAll(/^frame=\s*(\d+)\s*$/gm)];
  return all.length?Number(all.at(-1)[1]):NaN;
}
function check(v,streams,frames,p){
  const want=Math.ceil(p.duration*24);
  if(!v||streams.length!==1||v.codec_name!=='h264'||v.profile!=='High'||v.time_base!=='1/12288'||v.pix_fmt!=='yuv420p'||v.width!==1920||v.height!==1080||v.avg_frame_rate!=='24/1'||frames!==want||Math.abs(Number(v.duration)-want/24)>.002)throw Error('output contract');
  return v;
}
export async function verifyHeader(file,p,ffprobe='ffprobe',ffmpeg,signal){
  const {stdout}=await execFile(ffprobe,['-v','error','-show_streams','-of','json',file],{timeout:60000,windowsHide:true,signal,maxBuffer:4*1024*1024});
  const streams=JSON.parse(stdout).streams,v=streams.find(s=>s.codec_type==='video');
  if(v)v.nb_read_frames=String(v.nb_frames);
  return check(v,streams,Number(v?.nb_frames),p);
}
export function fullEvery(text){try{const n=JSON.parse(text)?.fullEvery;if(Number.isInteger(n)&&n>=0&&n<=1000)return n;}catch{}return 20;}
export async function verifyReceived(file,p,ffprobe='ffprobe',ffmpeg='ffmpeg',signal,{random=Math.random,knob}={}){
  let text=knob;if(text===undefined){try{text=await fs.readFile('/data/runtime/vf-home-clip-verify.json','utf8');}catch{text='';}}
  const every=fullEvery(text),full=every>0&&random()*every<1;
  return (full?verifyOnce:verifyHeader)(file,p,ffprobe,ffmpeg,signal);
}
export async function verifyOnce(file,p,ffprobe='ffprobe',ffmpeg='ffmpeg',signal){
  const stop=new AbortController(),both=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
  const options={timeout:60000,windowsHide:true,signal:both,maxBuffer:4*1024*1024};
  try{
    const [head,decode]=await Promise.all([
      execFile(ffprobe,['-v','error','-show_streams','-of','json',file],options),
      execFile(ffmpeg,['-v','error','-xerror','-nostdin','-nostats','-progress','pipe:1','-threads','2','-i',file,'-map','0:v:0','-fps_mode','passthrough','-f','null','-'],options),
    ]);
    const streams=JSON.parse(head.stdout).streams,v=streams.find(s=>s.codec_type==='video'),frames=decodedFrames(decode.stdout);
    if(v)v.nb_read_frames=String(frames);
    return check(v,streams,frames,p);
  }catch(error){stop.abort();throw error;}
}
