import preparerModule from './image-preparer.cjs';
import healthFastpath from './siglip-health-fastpath.cjs';
import localImages from './siglip-local-images.cjs';
import timeouts from './home-load-timeouts.cjs';
const sharedImagePreparer=preparerModule.createImagePreparer();
if(typeof sharedImagePreparer.stats==='function')globalThis.__vfHomeSiglipImagePreparerStats=sharedImagePreparer.stats;
// vf-custom:siglip-503-retry-v1 (2026-11-28): bounded jittered retry on transient Home PC HTTP 503
// (slot busy) and remove stale 5s-cached health.active_tasks pre-rejection before POST /rank.
// vf-custom:image-preparer-local-fastpath-v1 (2026-11-28): local FFlow reads bypass WAN semaphore;
// external WAN image URLs use timeoutsModule.imageTimeoutMs(target) (25 s vs 180 s local).
// vf-custom:siglip-submit-gate-v1 (2026-11-28): FIFO abort-aware submit gate right before POST /rank
// so prefetched batches wait ready in RAM and dispatch in <5 ms without triggering Home PC HTTP 503 storms.
export const RETRY_503_MAX=4;
export const RETRY_503_BASE_MS=500;
export const RETRY_503_STEP_MS=250;
export const RETRY_503_JITTER_MS=300;
const RETRY_503_MIN_REMAINING_MS=500;
const defaultRetry503Delay=attempt=>RETRY_503_BASE_MS+attempt*RETRY_503_STEP_MS+Math.floor(Math.random()*RETRY_503_JITTER_MS);

function sleepSignal(ms,signal){
  if(signal.aborted)return Promise.reject(signal.reason);
  return new Promise((resolve,reject)=>{
    const onAbort=()=>{clearTimeout(t);reject(signal.reason);};
    const t=setTimeout(()=>{signal.removeEventListener('abort',onAbort);resolve();},ms);
    t.unref?.();
    signal.addEventListener('abort',onAbort,{once:true});
  });
}

export function createSubmitGate({readLimit=()=>8}={}){
  let active=0,acquired=0,maxWaiting=0;
  const waiting=[];
  const limit=()=>{
    try{
      const n=Math.floor(Number(typeof readLimit==='function'?readLimit():readLimit));
      return Number.isSafeInteger(n)&&n>=1?Math.min(25,n):1;
    }catch{return 1;}
  };
  function pump(){
    while(waiting.length>0){
      const head=waiting[0];
      if(head.signal?.aborted){
        waiting.shift();
        head.cleanup();
        head.reject(head.signal.reason);
        continue;
      }
      if(active>=limit())break;
      waiting.shift();
      head.cleanup();
      active++;
      acquired++;
      let released=false;
      head.resolve(()=>{
        if(!released){
          released=true;
          active=Math.max(0,active-1);
          pump();
        }
      });
    }
  }
  function acquire(signal){
    if(signal?.aborted)return Promise.reject(signal.reason);
    if(active<limit()&&waiting.length===0){
      active++;
      acquired++;
      let released=false;
      return Promise.resolve(()=>{
        if(!released){
          released=true;
          active=Math.max(0,active-1);
          pump();
        }
      });
    }
    return new Promise((resolve,reject)=>{
      const entry={
        resolve,reject,signal,
        cleanup(){signal?.removeEventListener('abort',onAbort);},
      };
      const onAbort=()=>{
        const idx=waiting.indexOf(entry);
        if(idx>=0)waiting.splice(idx,1);
        entry.cleanup();
        reject(signal.reason);
        pump();
      };
      signal?.addEventListener('abort',onAbort,{once:true});
      waiting.push(entry);
      if(waiting.length>maxWaiting)maxWaiting=waiting.length;
      pump();
    });
  }
  return {
    acquire,
    stats:()=>({active,waiting:waiting.length,limit:limit(),acquired,maxWaiting}),
  };
}

export function createHomeSiglipRankSender({getScope,budget,readConfig,readToken,readTransfer,url,fflow,fetcher=fetch,prepareImages=sharedImagePreparer,localImagesModule=localImages,timeoutsModule=timeouts,retry503Max=RETRY_503_MAX,retry503Delay=defaultRetry503Delay,submitGate}){
  fetcher=healthFastpath.createHealthFetch({url,fetcher});
  const imageFetcher=localImagesModule.createLocalImageFetch({trusted:fflow?.baseUrl?.(),fetcher});
  const gate=submitGate||createSubmitGate({
    readLimit:()=>{
      let live=0;
      try{live=Number(globalThis.__vfHomeSiglipHealth?.getCapacity?.())||0;}catch{}
      if(live>=1)return Math.min(25,Math.floor(live));
      let cfg=8;
      try{cfg=Number(readConfig()?.siglipConcurrency)||8;}catch{}
      return Math.max(1,Math.min(25,Math.floor(cfg)));
    },
  });
  if(!String(url||'').endsWith('/siglip')&&typeof gate?.stats==='function'){
    globalThis.__vfHomeSiglipSubmitGateStats=gate.stats;
  }
  const rankHome=async function rankHome(body){
    const scope=getScope(),config=readConfig();
    if(!scope||config.enabled!==true||config.siglipEnabled!==true)return null;
    const deadlineAt=Date.now()+timeoutsModule.SIGLIP_MS;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutsModule.SIGLIP_MS);
    const signal=scope.signal?AbortSignal.any([controller.signal,scope.signal]):controller.signal;
    let ticket,releaseSubmit;
    async function read(response,limit,charged=false,readSignal=signal,onBytes){
      if(!response.ok)throw Error('HTTP '+response.status);
      if(Number(response.headers.get('content-length'))>limit)throw Error('image transfer limit');
      let size=0;const chunks=[];
      for await(const chunk of response.body){
        readSignal.throwIfAborted();size+=chunk.byteLength;
        if(size>limit)throw Error('image transfer limit');
        onBytes?.(chunk.byteLength);
        if(charged)ticket.addBytes(chunk.byteLength);
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks,size);
    }
    try{
      ticket=budget.open();
      const token=readToken();if(token.length<16)return null;
      const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
      const health=JSON.parse((await read(await fetcher(url+'/health',{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(timeoutsModule.HEALTH_MS)])}),16384)).toString());
      const mode=/^(1|true|yes|on)$/i.test(String(process.env.VIDFORGE_SIGLIP_LEGACY_TEXT||''))?'legacy':'siglip2';
      if(health.ready!==true||health.model_id!=='google/siglip2-base-patch16-384'||health.model_revision!=='f775b65a79762255128c981547af89addcfe0f88'
        ||!health.text_modes?.includes(mode)||health.multi_query!==true)return null;
      const transfer=readTransfer(),imageLimit=transfer.siglipMaxImageMb*1024*1024,bodyLimit=Math.max(45,transfer.siglipMaxImageMb)*1024*1024;
      if(!Number.isSafeInteger(health.transferLimits?.siglipMaxImageMb)||health.transferLimits.siglipMaxImageMb<transfer.siglipMaxImageMb)return null;
      // Do not reject on stale cached health.active_tasks (cached up to 5s by siglip-health-fastpath):
      // submitGate enforces live siglipConcurrency before POST /rank and transient 503s are retried below.
      const trusted=fflow?.baseUrl?new URL(fflow.baseUrl()):null;
      if(body.candidates.some(candidate=>typeof candidate.image_url!=='string'))return null;
      let total=0;
      const candidates=await prepareImages({candidates:body.candidates,signal,
        readLimit:()=>readConfig().siglipConcurrency,
        isLocal:candidate=>Boolean(imageFetcher.isLocalUrl?.(candidate?.image_url)),
        fetchImage:async(candidate,imageSignal)=>{
          const target=new URL(candidate.image_url),imageHeaders={'User-Agent':'vidforge-siglip-engine/1.0'};
          if(trusted&&target.origin===trusted.origin&&target.pathname.startsWith('/v1/download/')&&fflow.authHeaders)Object.assign(imageHeaders,fflow.authHeaders());
          const imageTimeoutMs=typeof timeoutsModule.imageTimeoutMs==='function'?timeoutsModule.imageTimeoutMs(target):timeoutsModule.IMAGE_MS;
          const fetchSignal=AbortSignal.any([imageSignal,AbortSignal.timeout(imageTimeoutMs)]);
          const response=await imageFetcher(candidate.image_url,{headers:imageHeaders,redirect:'error',signal:fetchSignal});
          try{
            const type=response.headers.get('content-type');if(type&&!type.toLowerCase().startsWith('image/'))throw Error('image type');
            const bytes=await read(response,imageLimit,true,fetchSignal,n=>{
              total+=n;if(total>bodyLimit)throw Error('request transfer limit');
            });
            return {id:candidate.id,image_base64:bytes.toString('base64'),metadata:candidate.metadata||{}};
          }catch(error){await response.body?.cancel().catch(()=>{});throw error;}
        }});
      const request={query:body.query,candidates,text_mode:mode};
      for(const key of ['queries','negative_queries','negative_weight'])if(body[key]!==undefined)request[key]=body[key];
      const payload=JSON.stringify(request);
      releaseSubmit=await gate.acquire(signal);
      signal.throwIfAborted();
      const retryStats=(globalThis.__vfHomeSiglip503Retry??={retries:0,recovered:0,gaveUp:0,last503At:null,lastRecoveredAt:null});
      scope.pcSubmitted=true;
      let response,retried=0;
      for(;;){
        response=await fetcher(url+'/rank',{method:'POST',headers,body:payload,signal});
        if(response.status!==503)break;
        signal.throwIfAborted();
        const delay=Math.max(0,Number(retry503Delay(retried))||0);
        let currentConfig=config;try{currentConfig=readConfig()||config;}catch{}
        if(retried>=retry503Max||currentConfig.enabled!==true||currentConfig.siglipEnabled!==true
          ||deadlineAt-Date.now()<=delay+RETRY_503_MIN_REMAINING_MS){
          retryStats.gaveUp++;retryStats.last503At=new Date().toISOString();
          break;
        }
        retried++;retryStats.retries++;retryStats.last503At=new Date().toISOString();
        await response.body?.cancel?.().catch(()=>{});
        await sleepSignal(delay,signal);
      }
      if(!response.ok)await response.body?.cancel?.().catch(()=>{});
      const result=JSON.parse((await read(response,2*1024*1024)).toString()),expected=new Set(body.candidates.map(c=>c.id));
      if(result.status!=='completed'||!Array.isArray(result.results)||result.results.length!==expected.size)throw Error('incomplete GPU ranking');
      for(const row of result.results)if(!expected.delete(row.id)||typeof row.score!=='number'||!Number.isFinite(row.score)||row.error)throw Error('invalid GPU ranking');
      if(retried>0){retryStats.recovered++;retryStats.lastRecoveredAt=new Date().toISOString();}
      return result;
    }finally{scope.pcSubmitted=false;ticket?.close();releaseSubmit?.();clearTimeout(timer);controller.abort();}
  };
  rankHome.submitGate=gate;
  return rankHome;
}

export function createHomeSiglipClient({client,getScope,isRecovery=()=>false,rankHome,newId=()=>crypto.randomUUID(),stats={completed:0,fallback:0,lastReason:null}}){
  if(client.__vfHomeSiglipTransport)return;
  const original=client.request,server=client.__vfNativeSiglipRequest||original;
  const finished=new Map();let retained=0;
  const remove=id=>{const entry=finished.get(id);if(entry){retained-=entry.bytes;finished.delete(id);}};
  const fallback=reason=>Object.assign(Error('Home SigLIP requires native recovery: '+reason),{code:'VF_HOME_SIGLIP_FALLBACK'});
  client.request=async function(path,options={}){
    if(isRecovery())return server.call(this,path,options);
    const id=String(path).startsWith('/embed/')?String(path).slice(7):null;
    if(id&&finished.has(id))return finished.get(id).result;
    const scope=getScope();if(!scope)return original.call(this,path,options);
    // Read-only model/health probes stay native: the RAM gate reads the model state through this
    // client, and a refusal here made every SigLIP slot count 2.1 GB instead of 512 MB (2026-11-07).
    if(String(options.method||'GET').toUpperCase()==='GET'&&/^\/(internal\/model\/status|health)$/.test(String(path)))
      return original.call(this,path,options);
    if(path!=='/embed'||String(options.method||'').toUpperCase()!=='POST'||!Array.isArray(options.body?.candidates))throw fallback('unsupported native endpoint');
    try{
      const result=await rankHome(options.body);
      if(!result)throw fallback('PC unavailable, busy or incompatible');
      const bytes=Buffer.byteLength(JSON.stringify(result))*4;
      if(bytes>64*1024*1024)throw fallback('result cache budget');
      while(finished.size&&(retained+bytes>64*1024*1024||finished.size>=512))remove(finished.keys().next().value);
      const taskId='vfpc-home-'+newId();finished.set(taskId,{result,bytes});retained+=bytes;
      const timer=setTimeout(()=>remove(taskId),120000);timer.unref?.();stats.completed++;
      return {task_id:taskId,status:'queued'};
    }catch(error){
      if(scope.signal?.aborted)throw scope.signal.reason;
      stats.fallback++;stats.lastReason=String(error?.message||error).slice(0,200);
      throw error?.code==='VF_HOME_SIGLIP_FALLBACK'?error:fallback(stats.lastReason);
    }
  };
  client.__vfHomeSiglipTransport={stats};return client.__vfHomeSiglipTransport;
}
