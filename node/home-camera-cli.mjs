import fs from 'node:fs/promises';
import {statSync,renameSync,appendFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {createMotionHook} from './home-graphics/motion-offload/hook.mjs';
import {cameraRequestAllowed} from './home-camera.mjs';
const AUDIT_LOG='/data/runtime/home-camera-cli.jsonl';
function writeAudit(entry){
  try{
    try{if(statSync(AUDIT_LOG).size>=4*1024*1024)renameSync(AUDIT_LOG,AUDIT_LOG+'.1');}catch{}
    appendFileSync(AUDIT_LOG,JSON.stringify(entry)+'\n');
  }catch{}
}
export async function executeCameraRequest(request){
  const startedAt=Date.now();
  let audited=false;
  const finish=(res,reason,extra={})=>{
    audited=true;
    const entry={at:startedAt/1000,offloaded:Boolean(res?.offloaded)};
    if(res?.verified)entry.verified=true;
    if(reason)entry.reason=reason;
    Object.assign(entry,extra,{elapsedMs:Date.now()-startedAt});
    writeAudit(entry);
    return res;
  };
  try{
    if(!cameraRequestAllowed(request.render))return finish({offloaded:false},'not_allowed');
    const config=JSON.parse(await fs.readFile('/data/runtime/pc-boost.json','utf8'));
    if(!config.enabled)return finish({offloaded:false},'disabled');
    const image=await fs.realpath(request.imagePath),parent=await fs.realpath(path.dirname(request.targetPath));
    if(!image.startsWith('/data/projects/')||!parent.startsWith('/data/projects/'))return finish({offloaded:false},'path_scope');
    const stat=await fs.stat(image);
    if(!stat.isFile()||stat.size<1||stat.size>16*1024*1024||path.extname(image).toLowerCase()!==path.extname(request.render.source))return finish({offloaded:false},'image_stat',{size:stat.size});
    try{await fs.lstat(request.targetPath);return finish({offloaded:false},'target_exists');}catch(e){if(e.code!=='ENOENT')throw e;}
    const workDir=await fs.mkdtemp(path.join(os.tmpdir(),'vf-home-camera-'));
    const token=(await fs.readFile('/data/runtime/pc-boost-token','utf8')).trim();
    let healthChannel=null;
    try{healthChannel=createRequire(import.meta.url)('./home-health-channel.cjs').install();}catch{}
    let failPhase='init',renderOk=false,lastStatus=null,lastErr=null,healthMs=null,renderMs=null,renderTries=0;
    const fetchImpl=async(url,options={})=>{
      const target=new URL(url);target.pathname=target.pathname.replace(/^\/motion\//,'/map/');
      const isHealth=target.pathname==='/map/health',isPost=options.method==='POST';
      if(isPost){
        const payload=JSON.parse(options.body);
        delete payload.compositionHtml;delete payload.renderOnlyHtml;
        payload.operation='native-camera-nvenc-v1';payload.render=request.render;
        options={...options,body:JSON.stringify(payload)};
        renderTries++;
      }
      const t0=Date.now();
      try{
        const resp=await fetch(target,options);
        const dt=Date.now()-t0;
        if(isHealth){healthMs=dt;if(!resp.ok){failPhase='health';lastStatus=resp.status;}}
        else if(isPost){renderMs=dt;lastStatus=resp.status;if(resp.ok)renderOk=true;else failPhase='render';}
        return resp;
      }catch(err){
        const dt=Date.now()-t0;
        if(isHealth){healthMs=dt;failPhase='health';lastErr=`${err?.name||'Error'}:${String(err?.message||'').slice(0,120)}`;}
        else if(isPost){renderMs=dt;failPhase='render';lastErr=`${err?.name||'Error'}:${String(err?.message||'').slice(0,120)}`;}
        throw err;
      }
    };
    try{
      const hook=createMotionHook(async()=>({offloaded:false}),{
        endpoint:'http://10.0.3.1:18191',token,contract:'vf27-cartograph-vulkan-v1',
        permitted:()=>true,ffmpeg:'ffmpeg',ffprobe:'ffprobe',requiredBackend:'NVENC High',
        fetchImpl,healthTimeoutMs:15000,remoteResource:'ffmpeg',freshNativeBudget:true});
      const result=await hook({workers:1,assets:[{filename:request.render.source,localPath:image}],
        targetPath:request.targetPath,workDir,fps:24,resolution:'1920x1080',timeoutMs:600000},
        {duration:request.render.duration_frames/24});
      if(!result.videoPath){
        return finish({offloaded:false},renderOk?'receive_or_verify':failPhase,{httpStatus:lastStatus,error:lastErr,healthMs,renderMs,tries:renderTries,routed:healthChannel?.stats?.routed||0});
      }
      const receipt=JSON.parse(await fs.readFile(path.join(result.artifactsDir,'home-motion-receipt.json'),'utf8'));
      await fs.writeFile(request.targetPath+'.home-camera.json',JSON.stringify({...receipt,
        operation:'native-camera-nvenc-v1',gpuPolicy:'nvenc-high-qp14-v1',verified:true}),{flag:'wx'});
      return finish({offloaded:true,verified:true},null,{healthMs,renderMs,tries:renderTries,routed:healthChannel?.stats?.routed||0});
    }finally{
      try{healthChannel?.restore?.();}catch{}
      await fs.rm(workDir,{recursive:true,force:true});
    }
  }catch(err){
    if(!audited)finish({offloaded:false},'exception',{error:`${err?.name||'Error'}:${String(err?.message||'').slice(0,120)}`});
    throw err;
  }
}
if(process.argv[2]){
  try{console.log(JSON.stringify(await executeCameraRequest(JSON.parse(Buffer.from(process.argv[2],'base64')))));}
  catch{console.log(JSON.stringify({offloaded:false}));}
}
