'use strict';

// Candidate images partly come from slow external hosts (sorae.info, wikimedia, ...). A global cap of
// 14 fetches for all Home SigLIP requests kept 17-20 scopes "preparing" while the Home GPU idled
// (2026-11-07: ~23 ranks/min, queue 2,663). Cap = 2 x siglipConcurrency (max 48), 8 per request.
// vf-custom:image-preparer-local-fastpath-v1 (2026-11-28): local-disk FFlow reads bypass the shared
// WAN HTTP semaphore and run on an independent local-disk semaphore (MAX_LOCAL_ACTIVE = 32), so slow
// external WAN batches (i.ytimg.com, etc.) can never stall local-disk GPU scopes.
const MAX_ACTIVE=48,MAX_LOCAL_ACTIVE=32,PER_REQUEST=8;

// Share this instance across senders and hot-wrapper generations.
function createImagePreparer() {
  let active=0,localActive=0,localBypassed=0,wanAcquired=0;
  const waiting=[],localWaiting=[];
  function pump() {
    for(let i=0;i<waiting.length;) {
      const item=waiting[i];
      if(item.signal.aborted){waiting.splice(i,1);item.reject(item.signal.reason);continue;}
      let cap;
      try{cap=Math.max(1,Math.min(MAX_ACTIVE,2*Math.floor(Number(item.readLimit())||1)));}
      catch(error){waiting.splice(i,1);item.signal.removeEventListener('abort',item.abort);item.reject(error);continue;}
      if(active>=cap){i++;continue;}
      waiting.splice(i,1);active++;wanAcquired++;item.signal.removeEventListener('abort',item.abort);
      let released=false;
      item.resolve(()=>{if(!released){released=true;active--;pump();}});
    }
  }
  function pumpLocal() {
    for(let i=0;i<localWaiting.length;) {
      const item=localWaiting[i];
      if(item.signal.aborted){localWaiting.splice(i,1);item.reject(item.signal.reason);continue;}
      if(localActive>=MAX_LOCAL_ACTIVE){i++;continue;}
      localWaiting.splice(i,1);localActive++;localBypassed++;item.signal.removeEventListener('abort',item.abort);
      let released=false;
      item.resolve(()=>{if(!released){released=true;localActive--;pumpLocal();}});
    }
  }
  function acquire(readLimit,signal) {
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const item={readLimit,signal,resolve,reject};
      item.abort=()=>pump();signal.addEventListener('abort',item.abort,{once:true});
      waiting.push(item);pump();
    });
  }
  function acquireLocal(signal) {
    signal.throwIfAborted();
    if(localActive<MAX_LOCAL_ACTIVE&&localWaiting.length===0){
      localActive++;localBypassed++;
      let released=false;
      return Promise.resolve(()=>{if(!released){released=true;localActive--;pumpLocal();}});
    }
    return new Promise((resolve,reject)=>{
      const item={signal,resolve,reject};
      item.abort=()=>pumpLocal();signal.addEventListener('abort',item.abort,{once:true});
      localWaiting.push(item);pumpLocal();
    });
  }
  const prepareImages=async function prepareImages({candidates,signal,readLimit,fetchImage,isLocal}) {
    const controller=new AbortController();
    const combined=AbortSignal.any([signal,controller.signal]);
    const output=new Array(candidates.length);
    let next=0,failure;
    async function worker() {
      while(next<candidates.length) {
        let release;
        try {
          combined.throwIfAborted();
          const index=next++;
          const candidate=candidates[index];
          const local=typeof isLocal==='function'&&Boolean(isLocal(candidate));
          release=local?await acquireLocal(combined):await acquire(readLimit,combined);
          combined.throwIfAborted();
          output[index]=await fetchImage(candidate,combined);
        } catch(error) {
          if(!controller.signal.aborted){failure=error;controller.abort(error);}
          return;
        } finally {release?.();}
      }
    }
    await Promise.allSettled(Array.from({length:Math.min(PER_REQUEST,candidates.length)},worker));
    signal.throwIfAborted();
    if(controller.signal.aborted)throw failure;
    return output;
  };
  prepareImages.stats=()=>({active,waiting:waiting.length,localActive,localWaiting:localWaiting.length,localBypassed,wanAcquired});
  return prepareImages;
}

module.exports={createImagePreparer,MAX_ACTIVE,MAX_LOCAL_ACTIVE,PER_REQUEST};
