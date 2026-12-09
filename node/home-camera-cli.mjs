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
// vf-custom:camera-bulk-tunnels-v1 (2026-11-29). Owner: "... ob du bei anderen ffmpeg schritten mehr speed rausholen kannst".
// A camera render sends a ~3 MB request and gets a ~12 MB answer (the clip as base64). All of them used the main SSH
// tunnel (18191), which every other Node-side Home job shares. Measured 29.11.: Home renders in ~30 s whatever the load,
// but with six requests at once the answer needed 60-72 s to arrive on the main tunnel and 25 s spread over the bulk
// tunnels (132.5 s vs 67.2 s per request). In production the time after the render grew from 14.5 s (0-2 requests in
// flight) to 154 s (21+), all the while holding a Home scope and an ffmpeg slot. FFlow's bulk transfers use the same
// three extra tunnels since 06.11. (pc_ffmpeg_hook.py, same Home service behind them).
// The render POST now goes to a bulk port (random start per process, like vf-custom:bulk-spread-v1), each busy retry to
// the next one. A connect that never got through (forward absent, nothing sent) moves on and ends at the main tunnel.
// Health, cancel and the payload are unchanged. Hot knob /data/runtime/vf-camera-bulk.json
// {"enabled": true, "ports": [18391, 18491, 18591]}; no file = on, {"enabled": false} = main tunnel as before.
export const MAIN_PORT=18191,BULK_PORTS=Object.freeze([18391,18491,18591]),BULK_KNOB='/data/runtime/vf-camera-bulk.json';
export function parseBulkKnob(text){
  let raw=null;
  try{raw=JSON.parse(text);}catch{}
  if(raw&&raw.enabled===false)return {enabled:false,ports:[]};
  const ports=Array.isArray(raw?.ports)?[...new Set(raw.ports.filter(port=>BULK_PORTS.includes(port)))]:[...BULK_PORTS];
  return {enabled:ports.length>0,ports};
}
export function createBulkRoute(config,random=Math.random){
  const ports=config?.enabled?[...config.ports]:[];
  return {ports,next:ports.length?Math.floor(random()*ports.length)%ports.length:0,dead:new Set()};
}
const CONNECT_CODES=new Set(['ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','UND_ERR_CONNECT_TIMEOUT']);
// True only when the connection was never established: nothing of the request can have reached Home.
export function neverConnected(error){
  for(let e=error,depth=0;e&&depth<5;e=e.cause,depth++){
    if(Array.isArray(e.errors)&&e.errors.length>0)return e.errors.every(item=>CONNECT_CODES.has(item?.code));
    if(e.code!=null)return CONNECT_CODES.has(e.code);
  }
  return false;
}
// send(port) -> response. Returns {port, response} of the first route that accepted the connection.
export async function sendOverBulk(route,send){
  const live=route.ports.filter(port=>!route.dead.has(port)),start=live.length?route.next%live.length:0;
  route.next++;
  const order=[...live.slice(start),...live.slice(0,start),MAIN_PORT];
  for(const port of order){
    try{return {port,response:await send(port)};}
    catch(error){
      if(port===MAIN_PORT||!neverConnected(error))throw error;
      route.dead.add(port);
    }
  }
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
    let bulkText='';
    try{bulkText=await fs.readFile(BULK_KNOB,'utf8');}catch{}
    const route=createBulkRoute(parseBulkKnob(bulkText));
    let renderPort=null,renderedAt=null;
    // port = tunnel of the last render POST; afterMs = receiving and verifying the clip once Home has rendered it.
    const transfer=()=>({port:renderPort,afterMs:renderedAt==null?null:Date.now()-renderedAt});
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
        const resp=isPost?(await sendOverBulk(route,port=>{renderPort=port;const routed=new URL(target);routed.port=String(port);return fetch(routed,options);})).response:await fetch(target,options);
        const dt=Date.now()-t0;
        if(isHealth){healthMs=dt;if(!resp.ok){failPhase='health';lastStatus=resp.status;}}
        else if(isPost){renderMs=dt;lastStatus=resp.status;if(resp.ok){renderOk=true;renderedAt=Date.now();}else failPhase='render';}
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
        return finish({offloaded:false},renderOk?'receive_or_verify':failPhase,{httpStatus:lastStatus,error:lastErr,healthMs,renderMs,tries:renderTries,routed:healthChannel?.stats?.routed||0,...transfer()});
      }
      const receipt=JSON.parse(await fs.readFile(path.join(result.artifactsDir,'home-motion-receipt.json'),'utf8'));
      await fs.writeFile(request.targetPath+'.home-camera.json',JSON.stringify({...receipt,
        operation:'native-camera-nvenc-v1',gpuPolicy:'nvenc-high-qp14-v1',verified:true}),{flag:'wx'});
      return finish({offloaded:true,verified:true},null,{healthMs,renderMs,tries:renderTries,routed:healthChannel?.stats?.routed||0,...transfer()});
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
