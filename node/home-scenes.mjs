import previewStore from './scene-preview-store.cjs';
import sceneRetry from './home-scene-retry.cjs'; // 2026-12-21: a refused scene waits for Home AND the server, first one wins
// 2026.12.08.13 (2026.11.27.14: d390afd09e1842a44a184d6445232fe520346071a25c7769148477e362a155b2; identical after renaming)
export const SCENE_CALLBACK_HASH='e4564c8274e6e4382f256d5fbb261f5cb149797e58febfc33f9d4c155b7ef902';
// Home gets the native analysis budget minus a reserve for the native fallback (server scenes
// p95 36 s, max 85 s under full load, 2026-11-05). The former fixed 90 s cap timed out 5 of 8
// Home attempts in the render phase, so their detection ran again on the saturated server.
export const HOME_SCENE_MAX_MS=360000,NATIVE_SCENE_RESERVE_MS=120000;
export function wrapHomeScenes(original,d){
  return async function(r){
    const lease=d.getContext()?.leases?.get('ffmpeg'),scope=lease?.boosted;
    if(scope?.kind!=='video-trim')return original.call(this,r);
    const signal=r.signal||lease.signal;
    const check=()=>{if(signal?.aborted)throw signal.reason||Error('Cancelled');
      if(!d.validScope(scope))throw Error('Scene scope expired');};
    check();
    const budgetMs=Math.min(HOME_SCENE_MAX_MS,Number(r.deadlineTs)-Date.now()-NATIVE_SCENE_RESERVE_MS);
    if(d.enabled()&&budgetMs>=15000){
      /* 2026-11-29: reset restored (owner: remove the 28.11. scene-candidate guard); a scene detection frees its candidate slot */ scope.candidate=false;d.stats.attempted++;
      try{
        const result=await d.runCli({...r,jobId:scope.jobId,budgetMs},signal);
        check();
        if(result?.offloaded&&result.verified&&Array.isArray(result.shots)&&result.shots.length){
          if(!/^[a-zA-Z0-9_-]+$/.test(result.projectSlug||''))throw Error('Project scope');
          const publish=d.publishPreview||previewStore.createPublisher();
          const shots=result.shots.map(s=>{const {thumbnailPath,...shot}=s;
            if(typeof thumbnailPath!=='string'||thumbnailPath.includes('/../')||!thumbnailPath.startsWith('/data/projects/'+result.projectSlug+'/home-scene-previews/'+scope.jobId+'/'))throw Error('Preview scope');
            let inline={};
            if(r.includeThumbnailData){
              const fs=process.getBuiltinModule('fs');
              if(fs.statSync(thumbnailPath).size>2*1024*1024)throw Error('Scene preview size');
              inline={thumbnail_data_url:'data:image/jpeg;base64,'+fs.readFileSync(thumbnailPath).toString('base64')};
            }
            return {...shot,thumbnail_url:publish(thumbnailPath,scope.jobId),...inline};});
          d.stats[result.backend==='NVDEC + CPU scenes'?'gpu':'cpu']++;
          try{d.record(scope,result.backend);}catch{}
          return {shots,videoFps:result.videoFps};
        }
      }catch(error){check();if(error?.name==='AbortError')throw error;}
    }
    d.stats.fallback++;check();
    return d.runRecovery(scope,()=>d.runNativeContext(scope,()=>original.call(this,r)),signal);
  };
}
export function installHomeScenes(d){
  if(globalThis.__vfHomeScenes?.version>=2)return globalThis.__vfHomeScenes;
  const previous=globalThis.__vfHomeScenes;
  if(previous&&!d.originalRender)throw Error('Original scene renderer required for update');
  if(!Array.isArray(d.getState()?.waiters)||typeof d.getRender()!=='function')throw Error('Scene native dependencies');
  const stats=previous?.stats||{attempted:0,gpu:0,cpu:0,fallback:0,tagged:0,pendingTagged:0};
  const deps={...d,stats};
  try{sceneRetry.wrapDeps(deps);}catch(e){console.warn('[home-scene-retry] not installed',e?.message||e);}
  d.setRender(wrapHomeScenes(d.originalRender||d.getRender(),deps));
  if(!globalThis.__vfHomeQueue.sceneStatusAttached){
    const originalStats=globalThis.__vfHomeQueue.stats;
    globalThis.__vfHomeQueue.stats=function(){return {...originalStats.call(this),scenes:{...stats}}};
    globalThis.__vfHomeQueue.sceneStatusAttached=true;
  }
  if(previous){previous.version=2;return previous;}
  const matches=fn=>d.hash(String(fn))===SCENE_CALLBACK_HASH;
  const sampler=d.getSlotMeasurer();
  d.setSlotMeasurer(function(request){const sample=sampler?.call(this,request);
    if(request?.resourceKey!=='ffmpegHome')return sample;
    return {run(callback){const scope=d.getContext()?.leases?.get('ffmpeg')?.boosted;
      if(scope?.candidate&&scope.kind==='video-normalize'&&matches(callback))scope.kind='video-trim';
      return sample?.run?sample.run(callback):callback();},finish(...args){return sample?.finish?.(...args);}};});
  const run=d.scheduler.run;
  d.scheduler.run=function(job,resource,callback,options){
    if(resource==='ffmpeg'&&d.enabled()&&matches(callback)){stats.tagged++;options={...options,homeKind:'video-normalize-candidate'};}
    return run.call(this,job,resource,callback,options);};
  for(const w of d.getState().waiters)if(w.resourceKey==='ffmpeg'&&w.opKey==='b_roll_video'&&!w.homeKind){
    w.homeKind='video-normalize-candidate';stats.pendingTagged++;}
  return globalThis.__vfHomeScenes={version:2,stats,activatedAt:new Date().toISOString()};
}
