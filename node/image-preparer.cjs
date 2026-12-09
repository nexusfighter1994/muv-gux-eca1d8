'use strict';

// Candidate images partly come from slow external hosts (sorae.info, wikimedia, ...). A global cap of
// 14 fetches for all Home SigLIP requests kept 17-20 scopes "preparing" while the Home GPU idled
// (2026-11-07: ~23 ranks/min, queue 2,663). Cap = 2 x siglipConcurrency (max 48), 8 per request.
// vf-custom:image-preparer-local-fastpath-v1 (2026-11-28): local-disk FFlow reads bypass the shared
// WAN HTTP semaphore and run on an independent local-disk semaphore (MAX_LOCAL_ACTIVE = 32), so slow
// external WAN batches (i.ytimg.com, etc.) can never stall local-disk GPU scopes.
// vf-custom:image-preparer-batch-first-v1 (2026-11-28): oldest-batch-first (monotonic batchSeq)
// scheduling on both localWaiting and waiting queues eliminates multi-batch convoy stalls
// (preparing=18, submitted=0) by finishing the oldest batch first instead of round-robin interleaving.
const MAX_ACTIVE=48,MAX_LOCAL_ACTIVE=32,PER_REQUEST=8;

// Share this instance across senders and hot-wrapper generations.
function createImagePreparer() {
  let active=0,localActive=0,localBypassed=0,wanAcquired=0,nextBatchSeq=0;
  const waiting=[],localWaiting=[];

  function pruneAborted(queue) {
    for(let i=0;i<queue.length;) {
      const item=queue[i];
      if(item.signal.aborted){
        queue.splice(i,1);
        item.signal.removeEventListener('abort',item.abort);
        item.reject(item.signal.reason);
        continue;
      }
      i++;
    }
  }

  function hasOlderWaiter(queue,seq) {
    for(let i=0;i<queue.length;i++) {
      if(!queue[i].signal.aborted&&queue[i].batchSeq<seq)return true;
    }
    return false;
  }

  let cachedLimitFn = null, cachedLimitVal = null, cachedLimitAt = -Infinity;
  function readCapCached(readLimit) {
    const now = Date.now();
    if (readLimit === cachedLimitFn && cachedLimitVal !== null && now - cachedLimitAt < 1000 && now >= cachedLimitAt) {
      return cachedLimitVal;
    }
    const raw = readLimit();
    const cap = Math.max(1, Math.min(MAX_ACTIVE, 2 * Math.floor(Number(raw) || 1)));
    cachedLimitFn = readLimit;
    cachedLimitVal = cap;
    cachedLimitAt = now;
    return cap;
  }

  function pump() {
    pruneAborted(waiting);
    while(waiting.length>0) {
      let bestIdx=-1,bestSeq=Infinity;
      for(let i=0;i<waiting.length;) {
        const item=waiting[i];
        if(item.signal.aborted){
          waiting.splice(i,1);
          item.signal.removeEventListener('abort',item.abort);
          item.reject(item.signal.reason);
          continue;
        }
        let cap;
        try{cap=readCapCached(item.readLimit);}
        catch(error){
          waiting.splice(i,1);
          item.signal.removeEventListener('abort',item.abort);
          item.reject(error);
          continue;
        }
        if(active<cap&&item.batchSeq<bestSeq){bestSeq=item.batchSeq;bestIdx=i;}
        i++;
      }
      if(bestIdx===-1)break;
      const [item]=waiting.splice(bestIdx,1);
      active++;wanAcquired++;item.signal.removeEventListener('abort',item.abort);
      let released=false;
      item.resolve(()=>{if(!released){released=true;active--;pump();}});
    }
  }

  function pumpLocal() {
    pruneAborted(localWaiting);
    while(localActive<MAX_LOCAL_ACTIVE&&localWaiting.length>0) {
      let bestIdx=0,bestSeq=localWaiting[0].batchSeq;
      for(let i=1;i<localWaiting.length;i++) {
        if(localWaiting[i].batchSeq<bestSeq){bestSeq=localWaiting[i].batchSeq;bestIdx=i;}
      }
      const [item]=localWaiting.splice(bestIdx,1);
      if(item.signal.aborted){
        item.signal.removeEventListener('abort',item.abort);
        item.reject(item.signal.reason);
        continue;
      }
      localActive++;localBypassed++;item.signal.removeEventListener('abort',item.abort);
      let released=false;
      item.resolve(()=>{if(!released){released=true;localActive--;pumpLocal();}});
    }
  }

  function acquire(readLimit,signal,batchSeq) {
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const item={readLimit,signal,batchSeq,resolve,reject};
      item.abort=()=>pump();signal.addEventListener('abort',item.abort,{once:true});
      waiting.push(item);pump();
    });
  }

  function acquireLocal(signal,batchSeq) {
    signal.throwIfAborted();
    if(localActive<MAX_LOCAL_ACTIVE&&localWaiting.length===0){
      localActive++;localBypassed++;
      let released=false;
      return Promise.resolve(()=>{if(!released){released=true;localActive--;pumpLocal();}});
    }
    return new Promise((resolve,reject)=>{
      const item={signal,batchSeq,resolve,reject};
      item.abort=()=>pumpLocal();signal.addEventListener('abort',item.abort,{once:true});
      localWaiting.push(item);pumpLocal();
    });
  }

  const prepareImages=async function prepareImages({candidates,signal,readLimit,fetchImage,isLocal}) {
    const batchSeq=++nextBatchSeq;
    const controller=new AbortController();
    const combined=AbortSignal.any([signal,controller.signal]);
    const output=new Array(candidates.length);
    let next=0,failure;
    async function worker() {
      let release,heldLocal=false;
      try {
        while(next<candidates.length) {
          combined.throwIfAborted();
          const index=next++;
          const candidate=candidates[index];
          const local=typeof isLocal==='function'&&Boolean(isLocal(candidate));
          if(local&&heldLocal&&localActive<=MAX_LOCAL_ACTIVE&&!hasOlderWaiter(localWaiting,batchSeq)){
            localBypassed++;
          } else {
            if(release){const prev=release;release=null;heldLocal=false;prev();}
            release=local?await acquireLocal(combined,batchSeq):await acquire(readLimit,combined,batchSeq);
            heldLocal=local;
          }
          combined.throwIfAborted();
          output[index]=await fetchImage(candidate,combined);
          if(!local){const prev=release;release=null;heldLocal=false;prev?.();}
        }
      } catch(error) {
        if(!controller.signal.aborted){failure=error;controller.abort(error);}
      } finally {
        if(release){const prev=release;release=null;heldLocal=false;prev();}
      }
    }
    await Promise.allSettled(Array.from({length:Math.min(PER_REQUEST,candidates.length)},worker));
    signal.throwIfAborted();
    if(controller.signal.aborted)throw failure;
    return output;
  };
  prepareImages.stats=()=>({
    active,waiting:waiting.length,localActive,localWaiting:localWaiting.length,
    localBypassed,wanAcquired,batches:nextBatchSeq,mode:'oldest-batch-first',
  });
  return prepareImages;
}

module.exports={createImagePreparer,MAX_ACTIVE,MAX_LOCAL_ACTIVE,PER_REQUEST};
