'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const exec=require('node:util').promisify(require('node:child_process').execFile);

function recipe(src,dst,r,n,opts){
  if(typeof src!=='string'||!/[.]source-\d+[.]mp4$/.test(src)||
     dst!==src.replace(/[.]source-(\d+)[.]mp4$/,'.ready-$1.mp4')||
     opts?.ffmpegAvailable||opts?.runFfmpeg||typeof r!=='number'||typeof n!=='number'||
     !(r>1&&r<=1.7&&n>=.1&&n<=60)||Number(r.toFixed(4))<=1)return;
  return {factor:r.toFixed(4),duration:n.toFixed(3)};
}
async function homeSlow(clip,target,spec,signal){
  const {stdout}=await exec('python',['-B',path.join(__dirname,'pc_slow_fit.py'),
    clip.file,target,clip.sha256,spec.factor,spec.duration],{timeout:115000,maxBuffer:16384,signal});
  return JSON.parse(stdout);
}
async function download(response,target){
  const n=Number(response.headers.get('content-length')),digest=response.headers.get('x-vf-sha256');
  if(!response.ok||!Number.isSafeInteger(n)||n<=0||n>16*1024*1024||!/^([0-9a-f]{64})$/.test(digest)){
    await response.body?.cancel();
    return {state:response.status===409?'busy':'invalid'};
  }
  const handle=await fs.open(target,'wx',0o600),hash=crypto.createHash('sha256');
  let total=0;
  try{
    for await(const buf of response.body){
      total+=buf.length;
      if(total>n)throw Error('overflow');
      hash.update(buf);
      await handle.writeFile(buf);
    }
    if(total!==n||hash.digest('hex')!==digest)throw Error('digest');
  }finally{await handle.close();}
  return {state:'done'};
}
async function probe(file,signal){
  const {stdout}=await exec('ffprobe',['-v','error','-protocol_whitelist','file','-f','mov',
    '-show_entries','stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,duration,nb_frames',
    '-of','json',file],{timeout:10000,killSignal:'SIGKILL',maxBuffer:32768,signal});
  return JSON.parse(stdout).streams;
}
function verified(input,output,duration){
  const video=input.filter(s=>s.codec_type==='video'),v=output[0];
  if(video.length!==1||output.length!==1||v.codec_type!=='video'||v.codec_name!=='h264'||
     v.pix_fmt!=='yuv420p'||v.width!==video[0].width||v.height!==video[0].height||
     !(v.width>0&&v.height>0)||v.r_frame_rate!==video[0].r_frame_rate||!(Number(v.nb_frames)>0))return false;
  const [a,b]=v.r_frame_rate.split('/').map(Number),fps=a/b;
  return fps>=1&&fps<=240&&Math.abs(Number(v.duration)-duration)<=Math.max(.05,2/fps)&&
    Math.abs(Number(v.nb_frames)-duration*fps)<=2.01;
}
async function render(clip,dst,spec,signal,send){
  const dir=await fs.mkdtemp(path.join(path.dirname(dst),'.vf-slow-'));
  const target=path.join(dir,'render.mp4');
  try{
    signal?.throwIfAborted();
    const result=await send(clip,target,spec,signal);
    if(result?.state!=='done')return result?.state||'empty';
    const st=await fs.lstat(target);
    if(!st.isFile()||!st.size||!verified(await probe(clip.file,signal),await probe(target,signal),Number(spec.duration)))return 'format';
    if(!await clip.unchanged())return 'changed';
    signal?.throwIfAborted();
    // Unlike rename, link refuses to overwrite a competing native result.
    await fs.link(target,dst);
    return 'done';
  }finally{await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});}
}
module.exports={recipe,homeSlow,download,verified,render};
