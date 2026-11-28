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

// Allow two full 25-request recovery waves without occupying new Home places.
// Total contexts stay capped at 75 (+ independent Home CPU OCR slots); native permits remain six, server cap unchanged.
const RECOVERY_HEADROOM=50;
function install(queue,{getState,getCapacity,claim,scopes,isAborted=()=>false,newNonce=randomUUID,
  getOcrCapacity=defaultOcrCapacity,markExistingCandidatesAsOcr=false}) {
  if(queue.__vfRecoveryHeadroom?.version===4)return queue;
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
      const maxScopes=gpuCap+ocrCap+RECOVERY_HEADROOM;
      while(gpuScopes().length<gpuCap&&scopes.size<maxScopes) {
        const w=getState().waiters.filter(eligibleGpu)
          .filter(w=>w.homeKind!=='siglip-home-candidate'||gpuCandidates()<candidateCap())
          .sort(byPriority)[0];
        if(!w)break;
        admit(w,false);
      }
      while(ocrScopes().length<ocrCap&&scopes.size<maxScopes) {
        const w=getState().waiters.filter(eligibleOcr).sort(byPriority)[0];
        if(!w)break;
        admit(w,true);
      }
    } finally {draining=false;}
  };
  const stats=function(){
    const value=originalStats.call(this),gpu=gpuScopes(),ocr=ocrScopes(),ocrCap=ocrCapacity();
    const waiters=getState().waiters||[];
    return {...value,admitted:(Number(value.admitted)||0)+admitted,homeActive:gpu.length,
      ocrActive:ocr.length,ocrCapacity:ocrCap,
      gpuQueued:waiters.filter(eligibleGpu).length,ocrQueued:waiters.filter(eligibleOcr).length,
      candidateActive:gpuCandidates(),preparing:gpu.filter(s=>!s.pcSubmitted).length,
      recoveryHeadroom:RECOVERY_HEADROOM,totalCapacity:capacity()+ocrCap+RECOVERY_HEADROOM,candidateCap:candidateCap()};
  };
  const handle={version:4,originalDrain,originalStats,previous,restore(){
    if(queue.drain!==drain||queue.stats!==stats)throw Error('SigLIP headroom ownership changed');
    queue.drain=originalDrain;queue.stats=originalStats;
    if(previous)queue.__vfRecoveryHeadroom=previous;else delete queue.__vfRecoveryHeadroom;
  }};
  queue.drain=drain;
  queue.stats=stats;
  queue.__vfRecoveryHeadroom=handle;
  return queue;
}
module.exports={RECOVERY_HEADROOM,install,createCandidateCap,defaultOcrCapacity};
