export const CAMERA_CALLBACK_HASHES=new Set([
  'fb2858b67a5c0c99ebb3e4a9a2ed37280a8403f949013217525ad5e674abec11',
  'ab53c80c8395330e176ee06102c6dcef46ada40eab55058c0b5390c7db72a7be',
  '75865c1cd4fdeb6e72253dc85d0fa6e3fea9f412ec809cda0bd8195dae82f744',
  '1e8853ffad802f896849710d649b0dcee11380c30b9b3ed5721262d54f6194e9',
  // 2026.12.08.13 (both camera callbacks identical after renaming)
  '08f0a85637fd1a4667ea1add34b546cc39aba850c9dc71deeb50405353fac5ef',
  'bd9901b1f50e7cc7074854b0fdee42237a52831c2a9abef89d11768bf7dab40b',
]);
export function cameraRequestAllowed(r){
  if(!r||Object.keys(r).sort().join(',')!=='camera_path,duration_frames,fps,source,target_resolution,wait_for_results')return false;
  const c=r.camera_path;
  return /^source\.(png|jpe?g|webp)$/.test(r.source)&&r.target_resolution==='1920x1080'
    &&r.fps===24&&Number.isInteger(r.duration_frames)&&r.duration_frames>0&&r.duration_frames<=360
    &&r.wait_for_results===false&&c&&typeof c==='object'&&!Array.isArray(c)&&c.treatment==null
    &&Object.keys(c).every(k=>['presentation','track','card','backdrop','interpolation','treatment'].includes(k))
    &&c.track&&typeof c.track==='object'&&!Array.isArray(c.track)
    &&Object.keys(c.track).length>0&&Object.keys(c.track).length<=9
    &&Object.values(c.track).every(s=>Array.isArray(s)&&s.length>0&&s.length<=1440
      &&s.every(v=>Number.isFinite(v)&&Math.abs(v)<=10000));
}
export function wrapHomeCamera(original,{getContext,enabled,makeRequest,runCli,runRecovery,
  runNativeContext,validScope,record=()=>{},stats}){
  return async function(request){
    const lease=getContext()?.leases?.get('ffmpeg'),scope=lease?.boosted;
    if(scope?.kind!=='video-trim')return original.call(this,request);
    const check=()=>{if(lease.signal?.aborted)throw lease.signal.reason||Error('Cancelled');
      if(!validScope(scope))throw Error('Home camera scope expired');};
    check();
    let body;
    if(enabled()&&!request.treatmentPlan&&!request.checkpoint?.remoteTask){
      try{body=makeRequest(request);}catch{}
    }
    if(cameraRequestAllowed(body)){
      scope.candidate=false;stats.attempted++;
      try{
        const result=await runCli({...request,render:body},lease.signal,scope);
        check();
        if(result?.offloaded===true&&result.verified===true){
          stats.gpu++;try{record(scope,request);}catch{}
          return {targetPath:request.targetPath,treatmentStatus:null};
        }
      }catch(error){check();if(error?.name==='AbortError')throw error;}
    }
    check();stats.fallback++;
    return runRecovery(scope,()=>runNativeContext(scope,()=>original.call(this,request)),lease.signal);
  };
}
export function installHomeCamera(d){
  if(globalThis.__vfHomeCamera)return globalThis.__vfHomeCamera;
  if(!Array.isArray(d.getState()?.waiters)||typeof d.getRender()!=='function'
    ||typeof d.scheduler?.run!=='function'||typeof d.getSlotMeasurer()!=='function')throw Error('Camera native dependencies');
  const stats={attempted:0,gpu:0,fallback:0,tagged:0,pendingTagged:0};
  const matches=fn=>CAMERA_CALLBACK_HASHES.has(d.hash(String(fn)));
  const sampler=d.getSlotMeasurer();
  d.setSlotMeasurer(function(request){
    const sample=sampler?.call(this,request);
    if(request?.resourceKey!=='ffmpegHome')return sample;
    return {run(callback){
      const scope=d.getContext()?.leases?.get('ffmpeg')?.boosted;
      if(scope?.candidate&&scope.kind==='video-normalize'&&matches(callback))scope.kind='video-trim';
      return sample?.run?sample.run(callback):callback();
    },finish(...args){return sample?.finish?.(...args);}};
  });
  d.setRender(wrapHomeCamera(d.getRender(),{...d,stats}));
  const run=d.scheduler.run;
  d.scheduler.run=function(job,resource,callback,options){
    if(resource==='ffmpeg'&&d.enabled()&&matches(callback)){
      stats.tagged++;options={...options,homeKind:'video-normalize-candidate'};
    }
    return run.call(this,job,resource,callback,options);
  };
  for(const w of d.getState().waiters){
    if(w.resourceKey==='ffmpeg'&&w.opKey==='b_roll_image'&&!w.homeKind){
      w.homeKind='video-normalize-candidate';stats.pendingTagged++;
    }
  }
  return globalThis.__vfHomeCamera={version:1,stats,activatedAt:new Date().toISOString()};
}
