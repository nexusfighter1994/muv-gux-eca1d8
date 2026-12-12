'use strict';
const fs=require('node:fs/promises');
const crypto=require('node:crypto');
const CONTRACT='vf-native-motion-validation-20261031-v1';
const MAX=32*1024*1024;
const CALLBACKS=[
  // Both audited 2026.12.08.13 callbacks. The contract gate still runs locally.
  '()=>__vfCustom.validateHomeMotion(t,{compositionHtml:o.html,assets:o.assets,fps:ONe,resolution:ocr,onStatus:ru().checkpointHeartbeat},n,Fn())',
  'async()=>W8()?{valid:!0,issues:[]}:__vfCustom.validateHomeMotion(t,{compositionHtml:n.html,assets:n.assets,fps:ONe,resolution:ocr,onStatus:ru().checkpointHeartbeat},r,Fn())',
  'async()=>j3()?{valid:!0,issues:[]}:__vfCustom.validateHomeMotion(t,{compositionHtml:n.html,assets:n.assets,fps:v_e,resolution:fWt},r,cl())',
  '()=>__vfCustom.validateHomeMotion(t,{compositionHtml:o.html,assets:o.assets,fps:v_e,resolution:fWt},n,cl())',
  'async()=>OU()?{valid:!0,issues:[]}:__vfCustom.validateHomeMotion(t,{compositionHtml:n.html,assets:n.assets,fps:W2e,resolution:HJt,onStatus:qu().checkpointHeartbeat},r,Rn())',
  '()=>__vfCustom.validateHomeMotion(t,{compositionHtml:o.html,assets:o.assets,fps:W2e,resolution:HJt,onStatus:qu().checkpointHeartbeat},n,Rn())',
];
const isCallback=fn=>CALLBACKS.includes(String(fn));
function validateResult(value){
  if(typeof value?.valid!=='boolean'||!Array.isArray(value.issues)||value.issues.length>1000
    ||(value.valid&&value.issues.some(i=>i?.severity!=='warning'))||(!value.valid&&!value.issues.length)
    ||(value.warnings!==undefined&&!Array.isArray(value.warnings)))throw Error('Invalid validation verdict');
  if(['infrastructure','mixed'].includes(value.failureType)||value.issues.some(i=>i?.category==='infrastructure'))throw Error('Validator infrastructure failure');
  return value;
}
function supported(p){
  return p&&Object.keys(p).every(k=>['compositionHtml','assets','fps','resolution','onStatus'].includes(k))
    &&(p.onStatus===undefined||typeof p.onStatus==='function')
    &&typeof p.compositionHtml==='string'&&Buffer.byteLength(p.compositionHtml)<=2*1024*1024
    &&Array.isArray(p.assets)&&p.assets.length<=32&&p.fps===24&&p.resolution==='1920x1080';
}
async function prepare(p,signal){
  if(!supported(p))throw Error('Unsupported validation input');
  const assets=[],names=new Set();let total=0;
  for(const a of p.assets){
    signal.throwIfAborted();
    if(!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,200}$/.test(a.filename)||a.filename.includes('..')||names.has(a.filename)
      ||Object.keys(a).some(k=>!['filename','localPath'].includes(k)))throw Error('Unsupported asset');
    names.add(a.filename);
    if(!a.localPath){assets.push({filename:a.filename});continue;}
    const file=await fs.open(a.localPath,'r');
    try{
      const before=await file.stat();
      if(!before.isFile()||before.size+total>MAX)throw Error('Asset size');
      const data=await file.readFile({signal}),after=await file.stat();
      if(data.length!==before.size||before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('Asset changed');
      total+=data.length;assets.push({filename:a.filename,data:data.toString('base64'),sha256:crypto.createHash('sha256').update(data).digest('hex')});
    }finally{await file.close();}
  }
  return {compositionHtml:p.compositionHtml,fps:p.fps,resolution:p.resolution,assets,contract:CONTRACT,realAssets:!['0','false','no','off'].includes(String(process.env.VIDFORGE_FRAMESHIFT_VALIDATE_REAL_ASSETS||'').trim().toLowerCase())};
}
// 2026-11-21 10:55Z (owner 21.11.: "Ja erhoehen deine Empfehlung machen go!"): Home validation was fixed at 2 slots
// while 1075 validations waited (oldest 26 h) and the server lane was RAM-blocked. The Home worker reports its slot
// count (VF_VALIDATION_SLOTS / validation-slots.json, 1-8); any reported capacity 1-8 is accepted and the
// dispatcher admits that many validations.
// vf-custom:home-motion-validation-health-v2 (2026-11-28): raise /health probe timeout 4s->30s,
// widen freshness window 12s->60s, and avoid wiping healthAt on single transient probe errors.
const MAX_CAPACITY=8;
const HEALTH_TIMEOUT_MS=30000;
const HEALTH_FRESH_MS=60000;
const HEALTH_POLL_MS=4000;
const MAX_PROBE_ERRORS=3;
const capacityOf=h=>Number.isInteger(h?.capacity)&&h.capacity>=1&&h.capacity<=MAX_CAPACITY?h.capacity:0;
const isValidHealth=h=>h?.ready===true&&h.contract===CONTRACT&&capacityOf(h)>0;
const isHardProbeError=error=>{
  const msg=String(error?.message||''),code=error?.code||error?.cause?.code;
  return /\bHTTP (401|403)\b/.test(msg)||['ECONNREFUSED','ENOENT','EACCES'].includes(code);
};
function create({queue,send,enabled,getSignal=()=>undefined,isAborted=()=>false,now=Date.now}){
  const stats={active:0,completed:0,rejected:0,fallback:0,last:null};
  let health=null,healthAt=0,probeErrors=0,consecutiveProbeErrors=0;
  const isFresh=()=>{const t=now();return healthAt>0&&t>=healthAt&&t-healthAt<HEALTH_FRESH_MS;};
  const handle={
    setHealth(h){
      health=h;
      if(isValidHealth(h)){healthAt=now();consecutiveProbeErrors=0;}
      else{healthAt=0;}
    },
    noteProbeError(error){
      probeErrors++;consecutiveProbeErrors++;
      if(isHardProbeError(error)||consecutiveProbeErrors>=MAX_PROBE_ERRORS||!isFresh()){health=null;healthAt=0;}
    },
    capacity(){return capacityOf(health)||2;},
    ready(){return enabled()&&isFresh();},
    snapshot(){return {...stats,ready:handle.ready(),capacity:handle.capacity(),health,healthAt,probeErrors,consecutiveProbeErrors,healthTimeoutMs:HEALTH_TIMEOUT_MS,healthFreshMs:HEALTH_FRESH_MS};},
    async run(native,p,context={}){
      if(!queue.ownsCurrent())return native();
      const caller=context.signal||getSignal(),controller=new AbortController();
      const signal=caller?AbortSignal.any([caller,controller.signal]):controller.signal;
      const check=()=>{signal.throwIfAborted();if(isAborted(context.jobId))throw Error('Motion job aborted');};
      const watch=setInterval(()=>{if(isAborted(context.jobId))controller.abort(Error('Motion job aborted'));},250);watch.unref?.();
      const timer=setTimeout(()=>controller.abort(Error('Home validation deadline')),360000);timer.unref?.();
      let recover=false;stats.active++;
      try{
        check();if(!enabled()||!supported(p))throw Error('Native validation required');
        const response=validateResult(await send(p,signal));check();
        stats.completed++;if(!response.valid)stats.rejected++;
        stats.last={jobId:context.jobId,at:new Date().toISOString(),valid:response.valid};
        console.info('[home-motion-validation] completed (Home PC)',JSON.stringify(stats.last));
        return response;
      }catch(error){
        caller?.throwIfAborted();if(isAborted(context.jobId))throw error;
        stats.fallback++;healthAt=0;recover=true;
      }finally{clearInterval(watch);clearTimeout(timer);stats.active--;controller.abort();}
      if(recover)return queue.native(()=>{caller?.throwIfAborted();if(isAborted(context.jobId))throw Error('Motion job aborted');return native();});
    },
  };
  return handle;
}
function start({queue,enabled,isAborted}){
  const readToken=()=>require('node:fs').readFileSync(process.env.VF_PC_BOOST_TOKEN_FILE||'/data/runtime/pc-boost-token','utf8').trim();
  const request=require('./home-ocr.cjs').socketRequest;
  const socket='/data/runtime/home-motion-validation.sock';
  const handle=create({queue,enabled,isAborted,send:async(p,signal)=>{
    const body=await prepare(p,signal);
    const response=await request('/validate',body,signal,readToken(),socket,350000);
    if(response?.contract!==CONTRACT)throw Error('Validation contract mismatch');
    return response.result;
  }});
  let probing=false;
  const probe=async()=>{if(probing)return;probing=true;try{handle.setHealth(await request('/health',undefined,AbortSignal.timeout(HEALTH_TIMEOUT_MS),readToken(),socket,HEALTH_TIMEOUT_MS));}catch(error){handle.noteProbeError(error);}finally{probing=false;}};
  handle.probe=probe;
  handle.timer=setInterval(probe,HEALTH_POLL_MS);handle.timer.unref();void probe();
  globalThis.__vfHomeMotionValidation=handle;
  require('./home-motion-readiness-batch.cjs').install(queue,handle);
  const app=globalThis.__vfCustomApp,stack=app?._router?.stack||app?.router?.stack;
  for(const layer of stack||[]){
    if(layer.route?.path!=='/api/pc-boost'||!layer.route.methods.get)continue;
    const entry=layer.route.stack.at(-1),previous=entry.handle;
    if(previous.__vfMotionValidationStatus)continue;
    const wrapped=function(req,res,next){const json=res.json;res.json=function(body){res.json=json;return json.call(this,{...body,homeMotionValidation:handle.snapshot()});};return previous.call(this,req,res,next);};
    wrapped.__vfMotionValidationStatus=true;entry.handle=wrapped;
  }
  return handle;
}
function upgradeLiveHandle(handle,{enabled,probeFn,now=Date.now,schedule=(fn,ms)=>setInterval(fn,ms)}={}){
  if(handle.__vfHealthReadinessV2?.version===2)return handle.__vfHealthReadinessV2;
  if(!handle||['setHealth','capacity','ready','snapshot','run'].some(k=>typeof handle[k]!=='function')||typeof enabled!=='function')
    throw Error('Live validation handle interface unavailable');
  const readToken=()=>require('node:fs').readFileSync(process.env.VF_PC_BOOST_TOKEN_FILE||'/data/runtime/pc-boost-token','utf8').trim();
  const request=require('./home-ocr.cjs').socketRequest;
  const socket='/data/runtime/home-motion-validation.sock';
  const doProbe=probeFn||(()=>request('/health',undefined,AbortSignal.timeout(HEALTH_TIMEOUT_MS),readToken(),socket,HEALTH_TIMEOUT_MS));
  const orig={setHealth:handle.setHealth,capacity:handle.capacity,ready:handle.ready,snapshot:handle.snapshot,run:handle.run,timer:handle.timer};
  const seed=orig.snapshot.call(handle);
  let health=seed.health||null,healthAt=isValidHealth(seed.health)?(Number(seed.healthAt)||0):0;
  let probeErrors=0,consecutiveProbeErrors=0,probing=false,restored=false,lastFallback=Number(seed.fallback)||0;
  const isFresh=()=>{const t=now();return healthAt>0&&t>=healthAt&&t-healthAt<HEALTH_FRESH_MS;};
  const syncFallback=()=>{const cur=Number(orig.snapshot.call(handle).fallback)||0;if(cur>lastFallback){lastFallback=cur;healthAt=0;}};
  const setHealth=h=>{
    health=h;
    if(isValidHealth(h)){healthAt=now();consecutiveProbeErrors=0;}
    else{healthAt=0;}
  };
  const noteProbeError=error=>{
    probeErrors++;consecutiveProbeErrors++;
    if(isHardProbeError(error)||consecutiveProbeErrors>=MAX_PROBE_ERRORS||!isFresh()){health=null;healthAt=0;}
  };
  const capacity=()=>capacityOf(health)||2;
  const ready=()=>restored?orig.ready.call(handle):enabled()&&isFresh();
  const snapshot=()=>{
    const base=orig.snapshot.call(handle);
    if((Number(base.fallback)||0)>lastFallback){lastFallback=Number(base.fallback)||0;healthAt=0;}
    return {...base,ready:ready(),capacity:capacity(),health,healthAt,probeErrors,consecutiveProbeErrors,healthTimeoutMs:HEALTH_TIMEOUT_MS,healthFreshMs:HEALTH_FRESH_MS,readinessVersion:2};
  };
  const run=async function(...args){
    try{return await orig.run.apply(this,args);}
    finally{syncFallback();}
  };
  const probe=async()=>{
    if(probing||restored)return;probing=true;
    try{setHealth(await doProbe());}
    catch(error){noteProbeError(error);}
    finally{probing=false;}
  };
  if(orig.timer)clearInterval(orig.timer);
  const timer=schedule(probe,HEALTH_POLL_MS);timer?.unref?.();
  Object.assign(handle,{setHealth,noteProbeError,capacity,ready,snapshot,run,probe,timer});
  void probe();
  const owner={version:2,healthTimeoutMs:HEALTH_TIMEOUT_MS,healthFreshMs:HEALTH_FRESH_MS,maxProbeErrors:MAX_PROBE_ERRORS,
    restore(){
      if(restored)return;restored=true;clearInterval(timer);
      for(const [k,v] of Object.entries({setHealth,capacity,ready,snapshot,run}))if(handle[k]===v)handle[k]=orig[k];
      delete handle.noteProbeError;delete handle.probe;
      if(handle.__vfHealthReadinessV2===owner)delete handle.__vfHealthReadinessV2;
    }};
  handle.__vfHealthReadinessV2=owner;
  return owner;
}
module.exports={CONTRACT,CALLBACKS,MAX_CAPACITY,HEALTH_TIMEOUT_MS,HEALTH_FRESH_MS,HEALTH_POLL_MS,MAX_PROBE_ERRORS,capacityOf,isCallback,validateResult,supported,prepare,create,start,upgradeLiveHandle};
