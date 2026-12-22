'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const KIND = 'black-lead', MAX = 16*1024*1024;
const fit = require('./slow-fit.cjs');
const SLOW='()=>DRs(_r,bt,At.window.slowFactor,V,u)';
const cli = '/app/engines/fflow/src/core/pc_black_cli.py';
const enabled = () => !fs.existsSync('/data/runtime/vf-black-lead.off');
// 2026-12-21 black-cap-v1: while trims were queued only 2 of these 3-7 s checks could run (5 with nothing else waiting):
// 11 per minute, median wait 895 s, and every b-roll video segment needs one. `first` checks get the first free slots,
// `max` in total. /data/runtime/vf-black-lead.json {"first": 6, "max": 8}, read every 5 s; {"first":2,"max":5} = as before.
const CAPS = Object.freeze({first: 6, max: 8});
function createCapReader({file='/data/runtime/vf-black-lead.json', read=p=>fs.readFileSync(p,'utf8'), now=Date.now}={}) {
  let at=-Infinity, value=CAPS;
  return ()=>{
    const t=now();
    if(t-at<5000 && t>=at)return value;
    at=t; value=CAPS;
    try{
      const k=JSON.parse(read(file)), ok=n=>Number.isInteger(n)&&n>=1&&n<=12;
      const max=ok(k?.max)?k.max:CAPS.max; value={max, first:Math.min(max, ok(k?.first)?k.first:CAPS.first)};
    }catch{}
    return value;
  };
}

async function media(file) {
  const root = path.join(process.env.DATA_DIR || '/data','projects') + path.sep;
  if (typeof file !== 'string' || !file.startsWith(root) ||
      !/\.(?:source|ready)-[0-9]+\.mp4$/.test(file) || await fs.promises.realpath(file)!==file) return;
  const st = await fs.promises.lstat(file,{bigint:true});
  if (!st.isFile() || st.size<=0n || st.size>BigInt(MAX)) return;
  const sha = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) sha.update(chunk);
  return {file, size:Number(st.size),sha256:sha.digest('hex'),async unchanged(){
    const now=await fs.promises.lstat(file,{bigint:true});
    return ['dev','ino','size','mtimeNs','ctimeNs'].every(k=>st[k]===now[k]);
  }};
}

function decodeResult(result, clip) {
  if (result?.state!=='done' || result.version!==1 || result.sha256!==clip.sha256 ||
      !Number.isSafeInteger(result.frames) || result.frames<1 ||
      !Array.isArray(result.runs) || result.runs.length>128) throw Error('contract');
  let prev=-Infinity;
  return result.runs.map(pair=>{
    if (!Array.isArray(pair)||pair.length!==2 ||
        !pair.every(x=>typeof x==='string' && /^-?\d{1,6}(?:\.\d{1,12})?$/.test(x)) ||
        Number(pair[0])<prev || Number(pair[1])<=Math.max(0,Number(pair[0]))) throw Error('interval');
    prev=Number(pair[1]);
    return 'black_start:'+pair[0]+' black_end:'+pair[1];
  }).join('\n');
}

async function home(clip,signal) {
  const {stdout}=await exec('python',['-B',cli,clip.file,clip.sha256],
    {timeout:85000,killSignal:'SIGKILL',maxBuffer:65536,signal});
  return JSON.parse(stdout);
}

// Use the original queue's scope map, gate, claim and release. No FFlow pool worker
// is needed for an analysis. Give a few short probes (caps.first) the first free
// slots; a continuously full render backlog must not starve the checks.
function attach(queue, {scopes,capacity,getState,memoryGate,claim}, isAborted, ready, caps=createCapReader()) {
  const original=queue.drain;
  let running=false;
  const kinds=new Set([KIND,'black-legacy','slow-fit']);
  const blackCount=()=>Array.from(scopes.values()).filter(s=>kinds.has(s.kind)).length;
  const valid=w=>w.resourceKey==='ffmpeg' && kinds.has(w.homeKind) && !isAborted(w.jobId);
  const room=cap=>scopes.size<capacity() && blackCount()<cap && ready();
  async function drain(...args){
    if(running)return;
    running=true;
    try {
      const {first,max}=caps();
      await fill(first);
      await original.apply(this,args);
      await fill(max);
    } finally {running=false;}
  }
  async function fill(cap){
      while(room(cap)){
        const state=getState();
        const slowFree=![...scopes.values()].some(s=>s.kind==='slow-fit');
        let w;
        const rank=x=>slowFree&&x.homeKind==='slow-fit'?0:1;
        for(const x of state.waiters) if(valid(x) && (!w || x.priority<w.priority ||
            (x.priority===w.priority && (rank(x)<rank(w)||rank(x)===rank(w)&&x.seq<w.seq)))) w=x;
        if(!w)break;
        const gate=await memoryGate({key:'ffmpegHome',lane:'ffmpeg',jobId:w.jobId,
          opKey:w.opKey||null,quality:w.quality||null,active:scopes.size,limit:capacity()});
        if(!(gate===true||gate?.allowed===true)||!room(cap))break;
        if(!state.waiters.includes(w)||!valid(w))continue;
        const scope={kind:w.homeKind,jobId:w.jobId,nonce:crypto.randomUUID(),resourceKey:w.resourceKey,
          opKey:w.opKey||null,quality:w.quality||null,candidate:false};
        scopes.set(scope.nonce,scope);
        try {claim(w,scope);} catch(e){scopes.delete(scope.nonce);throw e;}
      }
  }
  queue.drain=drain;
  return ()=>{if(queue.drain===drain)queue.drain=original;};
}

function install({original,detect,queue,parts,getContext,isAborted,takePod,load=media,
                  sendHome=home,on=enabled,now=Date.now,scheduler,slowNative,slowRender=fit.render}) {
  if (original.blackLead || !queue || !parts || typeof getContext!=='function') throw Error('black bindings');
  const stats={version:3,started:new Date().toISOString(),home:0,vultr:0,local:0,acceptedBlack:0,
    slowHome:0,slowVultr:0,slowLocal:0,slowRecovery:0,slowQueued:0,
    homeClaims:0,podBusy:0,homeMiss:0,podMiss:0,reasons:{},recovered:0};
  let homeAt=0,podAt=0,stopped=false;
  const live=()=>!stopped && on();
  const homeReady=()=>live() && now()>=homeAt;
  const detach=attach(queue,parts,isAborted,homeReady);
  const originalStats=queue.stats;
  queue.stats=function(...args){
    const base=originalStats.apply(this,args);
    const waiting=parts.getState?.().waiters.filter(w=>[KIND,'black-legacy','slow-fit'].includes(w.homeKind))||[];
    return {...base,admitted:base.admitted+stats.homeClaims,blackLead:{...stats,waiting:waiting.length}};
  };
  function miss(lane,reason){
    const key=lane+':'+(/^[a-zA-Z0-9_]{1,28}$/.test(reason)?reason:'failed');
    stats.reasons[key]=(stats.reasons[key]||0)+1;
    stats[lane+'Miss']++;
    const short=reason==='busy'||reason==='size'||reason==='unavailable'||reason==='declined';
    const wait=short?1500:reason==='unsupported'?120000:20000;
    if(lane==='home')homeAt=now()+wait;else podAt=now()+wait;
  }
  async function analyze(file,lane,execute) {
    try{
      const clip=await load(file);
      if(!clip){miss(lane,'size');return;}
      const result=await execute(clip);
      if(result?.state!=='done'){miss(lane,result?.state||'empty');return;}
      const raw=decodeResult(result,clip);
      if(!await clip.unchanged())throw Error('changed');
      // Reuse the shipped parser, rounding, lead merge and downstream decision.
      const parsed=await detect(file,{runFfmpeg:async()=>raw});
      if(!parsed||parsed.runs?.length!==result.runs.length)throw Error('parser');
      stats[lane==='home'?'home':'vultr']++;
      if(parsed.runs.length)stats.acceptedBlack++;
      return parsed;
    } catch(e){miss(lane,e?.killed?'deadline':e?.code||e?.name||'error');}
  }
  async function pod(jobId,task){
    if(live() && takePod && !isAborted(jobId) && stats.podBusy<2 && now()>=podAt){
      let lease;
      try {lease=takePod(jobId);} catch {miss('pod','admission');}
      if(lease){
        stats.podBusy++;
        try{
          return await task(lease);
        } finally {stats.podBusy--;lease.release();}
      }
    }
  }
  const tryPod=(id,file)=>pod(id,l=>analyze(file,'pod',clip=>l.check(clip)));
  async function dispatched(file,lease,scope,callback,custom=false){
    if(!queue.validScope(scope))throw Error('expired analysis');
    stats.homeClaims++;
    lease.signal?.throwIfAborted();
    if(!custom){
      let value=await tryPod(scope.jobId,file);
      lease.signal?.throwIfAborted();
      if(!value && homeReady())value=await analyze(file,'home',clip=>sendHome(clip,lease.signal));
      lease.signal?.throwIfAborted();
      if(value)return value;
    }
    return queue.runRecovery(scope,()=>{stats.recovered++;return callback();},lease.signal);
  }
  async function run(opts,callback){
    const {scheduler,jobId,clipPath}=opts;
    const native=()=>scheduler.run(jobId,'ffmpeg',callback,{operation:'black-lead-native'});
    if(isAborted(jobId)||getContext()?.leases?.has('ffmpeg')||!live())return native();
    const early=await tryPod(jobId,clipPath);
    if(isAborted(jobId))return native();
    if(early)return early;
    return scheduler.run(jobId,'ffmpeg',async()=>{
      const lease=getContext()?.leases?.get('ffmpeg'), scope=lease?.boosted;
      if(!scope || typeof scope!=='object'){stats.local++;return callback();}
      if(scope.kind!==KIND || !queue.validScope(scope))throw Error('invalid black-lead lease');
      return dispatched(clipPath,lease,scope,callback);
    // A short pause after one 'busy' answer must not turn the check into a server-only job: it waits for either side.
    },{homeKind:live()?KIND:null,operation:'black-lead-check'});
  }
  function wrapper(opts){
    const scheduler=opts?.scheduler;
    if(!scheduler||!opts.jobId||opts.deps?.detectBlackLead||!live())return original(opts);
    let first=true;
    const proxy={run(job,lane,fn,...rest){
      const initial=first;first=false;
      if(initial && job===opts.jobId && lane==='ffmpeg' && !rest.length &&
          String(fn)==='()=>(a.detectBlackLead||Fyo)(e)')return run(opts,fn);
      return scheduler.run(job,lane,fn,...rest);
    }};
    return original({...opts,scheduler:proxy});
  }
  async function legacy(file,opts){
    const lease=getContext()?.leases?.get('ffmpeg'), scope=lease?.boosted;
    if(scope?.kind!=='black-legacy')return detect(file,opts);
    return dispatched(file,lease,scope,()=>detect(file,opts),!!opts);
  }
  async function slow(src,dst,r,n,opts){
    const lease=getContext()?.leases?.get('ffmpeg'),scope=lease?.boosted;
    const fallback=()=>slowNative(src,dst,r,n,opts);
    if(scope?.kind!=='slow-fit'){stats.slowLocal++;return fallback();}
    if(!queue.validScope(scope))throw Error('expired slow-fit');
    stats.homeClaims++;
    const spec=fit.recipe(src,dst,r,n,opts);
    if(spec && live()){
      const clip=await load(src).catch(()=>null);
      if(clip){
        const attempt=async(lane,send)=>{
          try{
            const state=await slowRender(clip,dst,spec,lease.signal,send);
            if(state==='done'){stats[lane==='home'?'slowHome':'slowVultr']++;return dst;}
            miss(lane,state);
          }catch(e){miss(lane,e?.code||e?.name||'error');}
        };
        lease.signal?.throwIfAborted();
        const value=await pod(scope.jobId,l=>l.slow&&attempt('pod',l.slow)) ||
          (homeReady()&&!lease.signal?.aborted&&await attempt('home',fit.homeSlow));
        lease.signal?.throwIfAborted();
        if(value)return value;
      }
    }
    return queue.runRecovery(scope,()=>{stats.slowRecovery++;return fallback();},lease.signal);
  }
  const origRun=scheduler?.run;
  function routed(job,lane,fn,...rest){
    if(lane==='ffmpeg' && !rest.length && typeof fn==='function' && String(fn)===SLOW &&
       live() && !getContext()?.leases?.has('ffmpeg')){
      stats.slowQueued++;
      return origRun.call(this,job,lane,fn,{homeKind:'slow-fit',operation:'broll-slow-fit'});
    }
    return origRun.call(this,job,lane,fn,...rest);
  }
  if(scheduler&&slowNative)scheduler.run=routed;
  wrapper.blackLead={stats,original,legacy,detect,slow,slowNative,stop(){
    stopped=true;detach();queue.stats=originalStats;
    if(scheduler?.run===routed)scheduler.run=origRun;
  }};
  return wrapper;
}
module.exports={install,attach,decodeResult,media,createCapReader,CAPS};
