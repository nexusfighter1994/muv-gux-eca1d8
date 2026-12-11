export function isHomeLibraryTrimCallback(callback){
  return [
    "async()=>{let Eo=await CQt({sourceUrl:_n.entry.sourceUrl});return Rd({sourceUrl:Eo,localVideoUrl:Eo,videoFps:_n.entry.videoFps,startSec:_n.start_sec,endSec:_n.end_sec,targetPath:Dx.join(bo,`library-${_n.shot_id}.mp4`),deadlineTs:Date.now()+Op})}",
    "async()=>{let Un=await u7t({sourceUrl:qr.entry.sourceUrl});return Ls({sourceUrl:Un,localVideoUrl:Un,videoFps:qr.entry.videoFps,startSec:qr.start_sec,endSec:qr.end_sec,targetPath:Gw.join($n,`library-${qr.shot_id}.mp4`),deadlineTs:Date.now()+sf})}",
    'async()=>{let ro=await Y4t({sourceUrl:Lr.entry.sourceUrl});return zn({sourceUrl:ro,localVideoUrl:ro,videoFps:Lr.entry.videoFps,startSec:Lr.start_sec,endSec:Lr.end_sec,targetPath:Ck.join(Vr,`library-${Lr.shot_id}.mp4`),deadlineTs:Date.now()+Tp})}',
    '()=>Yn({sourceUrl:jr.entry.sourceUrl,localVideoUrl:jr.entry.sourceUrl,videoFps:jr.entry.videoFps,startSec:jr.start_sec,endSec:jr.end_sec,targetPath:AS.join(Wr,`library-${jr.shot_id}.mp4`),deadlineTs:Date.now()+lp})',
    '()=>Un({sourceUrl:$r.entry.sourceUrl,localVideoUrl:$r.entry.sourceUrl,videoFps:$r.entry.videoFps,startSec:$r.start_sec,endSec:$r.end_sec,targetPath:RS.join(qr,`library-${$r.shot_id}.mp4`),deadlineTs:Date.now()+up})',
  ].includes(String(callback));
}

const TRIM_INSTALLED=Symbol.for('vidforge.home-library-trim.installed');
export function installHomeLibraryTrim({scheduler,getSlotMeasurer,setSlotMeasurer,getContext}){
  if(scheduler[TRIM_INSTALLED])return;
  if(scheduler.run.__vfHomeLibraryTrim){
    Object.defineProperty(scheduler,TRIM_INSTALLED,{value:true,configurable:true});return;
  }
  const originalSampler=getSlotMeasurer();
  setSlotMeasurer(function(request){
    const sample=originalSampler?.call(this,request);
    if(request?.resourceKey!=='ffmpegHome')return sample;
    return {
      run(callback){
        const scope=getContext()?.leases?.get('ffmpeg')?.boosted;
        if(scope?.candidate&&scope.kind==='video-normalize'&&isHomeLibraryTrimCallback(callback)){
          // The original FFlow trim protocol owns its output, lease and recovery.
          scope.kind='video-trim';scope.candidate=false;
        }
        if(typeof sample?.run!=='function')throw Error('Original Home sampler unavailable');
        return sample.run(callback);
      },
      finish(...args){return sample?.finish?.(...args);},
    };
  });
  const originalRun=scheduler.run;
  const run=function(jobId,resource,callback,options){
    if(resource==='ffmpeg'&&isHomeLibraryTrimCallback(callback))
      options={...options,homeKind:'video-trim',operation:options?.operation||'home-library-trim'};
    return originalRun.call(this,jobId,resource,callback,options);
  };
  run.__vfHomeLibraryTrim=true;run.__vfHomeDirect=originalRun.__vfHomeDirect;
  scheduler.run=run;
  Object.defineProperty(scheduler,TRIM_INSTALLED,{value:true,configurable:true});
}
