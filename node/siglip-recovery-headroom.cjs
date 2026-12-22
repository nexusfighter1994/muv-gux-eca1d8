'use strict';
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
// vf-custom:siglip-candidate-cap-v1 (2026-11-13): the limit of 2 unconfirmed Home candidates starved the
// Home GPU (2 in preparation of 8 slots, 450 waiting, ~38 ranks/min; with 4: 124/min, queue gone in 4 min).
// Runtime value: /data/runtime/vf-siglip-candidate-cap.json {"cap":4}, 1-12; missing or invalid = 2.
const CANDIDATE_CAP_FILE=process.env.VF_SIGLIP_CANDIDATE_CAP_FILE||'/data/runtime/vf-siglip-candidate-cap.json';
function createCandidateCap({file=CANDIDATE_CAP_FILE,now=Date.now,read=path=>fs.readFileSync(path,'utf8')}={}) {
  let checked=-Infinity,cap=2;
  return ()=>{
    const time=now();
    if(time-checked>=1000){
      checked=time;
      try{const value=JSON.parse(read(file)).cap;cap=Number.isInteger(value)&&value>=1&&value<=12?value:2;}catch{cap=2;}
    }
    return cap;
  };
}

// vf-custom:siglip-ocr-decouple-v1 (2026-11-28): Home CPU OCR (__vfOcrCandidate) runs on Home PC CPU
// and must NOT consume Home GPU SigLIP slots (capacity 8). Admit GPU SigLIP and Home CPU OCR through
// independent slot pools while retaining shared scopes/serverView/recovery accounting.
function defaultOcrCapacity() {
  try {
    const snap=globalThis.__vfHomeOcr?.snapshot?.();
    if(!snap?.ready)return 0;
    const raw=snap.health?.capacity??snap.capacity;
    const c=Number(raw);
    const cap=Number.isSafeInteger(c)&&c>=1?Math.min(16,c):4;
    const gate=globalThis.__vfHomeOcrGate;
    const gateStats=typeof gate?.stats==='function'?gate.stats():gate;
    const gateLimit=Number(gateStats?.limit);
    return Number.isSafeInteger(gateLimit)&&gateLimit>=1?Math.min(cap,gateLimit):cap;
  } catch { return 0; }
}

// vf-custom:siglip-prefetch-pipeline-v1 (2026-11-28): buffer-guarded GPU prefetch headroom so VPS
// pre-fetches & encodes the next batches in the background while Home GPU runs full concurrency,
// automatically throttling extra prefetch to 0 above 72% buffer utilization (and failing closed when
// buffer stats are unavailable) so Home SigLIP buffer budget never exhausts.
const DEFAULT_PREFETCH_RATIO=0.72;
function defaultGetBuffers() {
  try { return globalThis.__vfHomeSiglipBuffers?.stats?.()||null; }
  catch { return null; }
}

// Allow two full 25-request recovery waves without occupying new Home places.
// Total contexts stay capped at gpuCap + prefetch + ocrCap + 50; native permits remain six, server cap unchanged.
const RECOVERY_HEADROOM=50;
// v6 (2026-12-21, owner: "Dannn fixe es!"): one video whose thumbnails were gone (resumed from saved work) held ALL 73
// scopes in native recovery; Home SigLIP got 0 requests, 941 waiters of every other video starved, segments 4/min.
// A job with `cap` scopes recovering gets no new scope until one ends; other jobs keep the rest.
// Runtime value: /data/runtime/vf-siglip-job-recovery-cap.json {"cap":12}, 1-60; missing or invalid = 12.
const JOB_RECOVERY_CAP_FILE=process.env.VF_SIGLIP_JOB_RECOVERY_CAP_FILE||'/data/runtime/vf-siglip-job-recovery-cap.json';
function createJobRecoveryCap({file=JOB_RECOVERY_CAP_FILE,now=Date.now,read=path=>fs.readFileSync(path,'utf8')}={}) {
  let checked=-Infinity,cap=12;
  return ()=>{
    const t=now();
    if(t-checked>=10000){
      checked=t;
      try{const value=JSON.parse(read(file)).cap;cap=Number.isInteger(value)&&value>=1&&value<=60?value:12;}catch{cap=12;}
    }
    return cap;
  };
}
function install(queue,{getState,getCapacity,claim,scopes,isAborted=()=>false,newNonce=randomUUID,
  getOcrCapacity=defaultOcrCapacity,getBuffers=defaultGetBuffers,prefetchRatio=DEFAULT_PREFETCH_RATIO,
  markExistingCandidatesAsOcr=false,jobRecoveryCap=createJobRecoveryCap()}) {
  if(queue.__vfRecoveryHeadroom?.version===6)return queue;
  if(!(scopes instanceof Map))throw Error('SigLIP scope registry required');
  const previous=queue.__vfRecoveryHeadroom||null;
  const originalDrain=queue.drain,originalStats=queue.stats;
  let draining=false,admitted=0;
  const candidateCap=createCandidateCap();
  const capacity=()=>Math.max(0,Math.min(25,Number(getCapacity())||0));
  const ocrCapacity=()=>{
    try { const n=Number(getOcrCapacity()); return Number.isSafeInteger(n)&&n>=1?Math.min(16,n):0; }
    catch { return 0; }
  };
  const prefetchAllowance=gpuCap=>{
    if(gpuCap<=0)return 0;
    let buf=null;
    try { buf=typeof getBuffers==='function'?getBuffers():null; } catch { return 0; }
    if(!buf||!(buf.maxBytes>0))return 0;
    if((Number(buf.reservedBytes)||0)>=buf.maxBytes*prefetchRatio)return 0;
    return Math.min(8,Math.max(4,Math.ceil(gpuCap/2)));
  };
  const isOcrWaiter=w=>w?.__vfOcrCandidate===true;
  const isOcrScope=s=>s?.ocr===true;
  if(markExistingCandidatesAsOcr){
    for(const s of scopes.values()){
      if(s&&!s.recovering&&s.candidate===true&&s.ocr===undefined)s.ocr=true;
    }
  }
  const gpuScopes=()=>[...scopes.values()].filter(s=>!s.recovering&&!isOcrScope(s));
  const ocrScopes=()=>[...scopes.values()].filter(s=>!s.recovering&&isOcrScope(s));
  const gpuCandidates=()=>gpuScopes().filter(s=>s.candidate).length;
  const eligibleGpu=w=>w.resourceKey==='siglip'&&['siglip-home','siglip-home-candidate'].includes(w.homeKind)
    &&!isOcrWaiter(w)&&!isAborted(w.jobId)&&!w.signal?.aborted;
  const eligibleOcr=w=>w.resourceKey==='siglip'&&w.homeKind==='siglip-home-candidate'
    &&isOcrWaiter(w)&&!isAborted(w.jobId)&&!w.signal?.aborted;
  let jobSkips=0;
  const recoveringByJob=()=>{const m=new Map();for(const s of scopes.values())if(s&&s.recovering)m.set(s.jobId,(m.get(s.jobId)||0)+1);return m;};
  const underJobCap=(byJob,cap)=>w=>{if((byJob.get(w.jobId)||0)<cap)return true;jobSkips++;return false;};
  const byPriority=(a,b)=>a.priority<b.priority?-1:a.priority>b.priority?1:a.seq-b.seq;
  const admit=(w,isOcr)=>{
    const scope={jobId:w.jobId,nonce:newNonce(),kind:'siglip-embed',resourceKey:'siglip',
      candidate:isOcr?true:w.homeKind==='siglip-home-candidate',ocr:Boolean(isOcr),
      signal:w.signal,opKey:w.opKey,quality:w.quality};
    scopes.set(scope.nonce,scope);
    try{claim(w,scope);admitted++;}catch(error){scopes.delete(scope.nonce);throw error;}
  };
  const drain=function(){
    if(draining)return;
    draining=true;
    try {
      const gpuCap=capacity();
      const ocrCap=ocrCapacity();
      let prefetch=prefetchAllowance(gpuCap);
      let maxScopes=gpuCap+prefetch+ocrCap+RECOVERY_HEADROOM;
      while(scopes.size<maxScopes) {
        const gpu=gpuScopes();
        if(gpu.length>=gpuCap+prefetch)break;
        const submittedCount=gpu.filter(s=>s.pcSubmitted).length;
        const preparingCount=gpu.length-submittedCount;
        if(gpu.length>=gpuCap&&preparingCount>=prefetch+Math.max(0,gpuCap-submittedCount))break;
        const w=getState().waiters.filter(eligibleGpu)
          .filter(w=>w.homeKind!=='siglip-home-candidate'||gpuCandidates()<candidateCap())
          .filter(underJobCap(recoveringByJob(),jobRecoveryCap()))
          .sort(byPriority)[0];
        if(!w)break;
        admit(w,false);
        prefetch=prefetchAllowance(gpuCap);
        maxScopes=gpuCap+prefetch+ocrCap+RECOVERY_HEADROOM;
      }
      while(ocrScopes().length<ocrCap&&scopes.size<maxScopes) {
        const w=getState().waiters.filter(eligibleOcr).filter(underJobCap(recoveringByJob(),jobRecoveryCap())).sort(byPriority)[0];
        if(!w)break;
        admit(w,true);
      }
    } finally {draining=false;}
  };
  const stats=function(){
    const value=originalStats.call(this),gpu=gpuScopes(),ocr=ocrScopes(),gpuCap=capacity(),ocrCap=ocrCapacity();
    const prefetch=prefetchAllowance(gpuCap);
    const waiters=getState().waiters||[];
    const submitted=gpu.filter(s=>s.pcSubmitted).length;
    return {...value,admitted:(Number(value.admitted)||0)+admitted,homeActive:gpu.length,
      ocrActive:ocr.length,ocrCapacity:ocrCap,
      gpuQueued:waiters.filter(eligibleGpu).length,ocrQueued:waiters.filter(eligibleOcr).length,
      candidateActive:gpuCandidates(),preparing:gpu.length-submitted,submitted,
      prefetchCap:prefetch,prefetchActive:Math.max(0,gpu.length-gpuCap),
      recoveryHeadroom:RECOVERY_HEADROOM,totalCapacity:gpuCap+prefetch+ocrCap+RECOVERY_HEADROOM,candidateCap:candidateCap(),
      jobRecoveryCap:jobRecoveryCap(),jobRecoverySkips:jobSkips,recoveringByJob:Object.fromEntries([...recoveringByJob()].map(([k,v])=>[String(k).slice(0,8),v]))};
  };
  const handle={version:6,originalDrain,originalStats,previous,restore(){
    if(queue.drain!==drain||queue.stats!==stats)throw Error('SigLIP headroom ownership changed');
    queue.drain=originalDrain;queue.stats=originalStats;
    if(previous)queue.__vfRecoveryHeadroom=previous;else delete queue.__vfRecoveryHeadroom;
  }};
  queue.drain=drain;
  queue.stats=stats;
  queue.__vfRecoveryHeadroom=handle;
  return queue;
}
module.exports={RECOVERY_HEADROOM,DEFAULT_PREFETCH_RATIO,install,createCandidateCap,createJobRecoveryCap,defaultOcrCapacity,defaultGetBuffers};
