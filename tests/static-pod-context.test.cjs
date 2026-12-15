'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {AsyncLocalStorage}=require('node:async_hooks');

test('hot install inside a render must not couple recurring probes to that job',async()=>{
  const vm=require("vm"),src=fs.readFileSync(require.resolve('../node/static-pod-hot.js'),'utf8');
  let cfg={enabled:true,host:'192.0.2.1',slots:32,vcpu:6,vramGb:16,reenableRender:true,renderTimeoutFactor:4},calls=[],job=null,loop,now=Date.parse('2026-01-01');
  const credit={at:"2026-01-01",instanceStatus:'active',remainingUsd:19.79,limitUsd:3,hourlyUsd:0.471};
  const readFileSync=f=>f.endsWith("credit.json")?JSON.stringify(credit):f.endsWith('pod.json')?JSON.stringify(cfg):'TEST-ONLY';
  const fake={require:(n)=>({readFileSync}),fetch:async(url,o)=>{calls.push([new URL(url).protocol,!!o.headers.Authorization]);return {ok:true,json:async()=>({status:"healthy",ffmpeg:{gpu:{ready:true,h264_nvenc:true}}})}},setInterval:f=>{loop=f;return {}},clearInterval(){},process:{_getActiveHandles:()=>[]},URL,AbortSignal,Date:class extends Date {static now(){return now}},vce:()=>'',wt:()=>{},hW:()=>{},Hlo:(e,t,s,o)=>o.timeoutMs,WGn:(e)=>({podId:e}),b7:{fflow:8000},ur:{pods:[],waiters:[]},Du:()=>({gpuFfmpegEnabled:true}),YYa:()=>{},MYa:()=>{},Dl:()=>{},IVt:()=>{},J2:()=>{},kVt:()=>{},HGn:async()=>{},xrt:()=>'dummy',ge:()=>new Date().toISOString(),R3:v=>Math.max(1,Math.floor((v-4)/2)),LM:p=>Math.min(p.safeConcurrency,(p.vramGb-4)/2),zGn:async()=>({ffmpeg:{gpu:{safe_concurrency:6}}})};
  const jBr=new AsyncLocalStorage(),Mhe=new AsyncLocalStorage(),uKr=new AsyncLocalStorage();
  const m6e=new AsyncLocalStorage(),_Ct=new AsyncLocalStorage(),ECt=new AsyncLocalStorage();
  const stores=[jBr,Mhe,uKr,m6e,_Ct,ECt];
  const context=()=>stores.map(s=>s.getStore());
  const controller=new AbortController(), timers=new Map(), seen=[];
  const active=[controller.signal,{jobId:'a'},{jobId:'a'},{jobId:'a',signal:controller.signal},{jobId:'a'},{remote:true}];
  const jobScope=fn=>stores.reduceRight((next,store,k)=>()=>store.run(active[k],next),fn)();
  Object.assign(fake,{jBr,Mhe,uKr,m6e,_Ct,ECt,SVt:()=>true,XYa(){},Irt:()=>true,
    fXa:async(job,label,work)=>work('pod'),
    setInterval(fn,ms){timers.set(ms,AsyncLocalStorage.bind(fn));return {};},
    async _Gn(){
      seen.push(context());
      if(jBr.getStore()?.aborted)return null;
      return {status:'healthy',concurrency:2,running:0,queued:0};
    }});
  fake.ur.pods.push({id:'vultrtest',state:'ready',capabilities:{render:true},inflight:0,vramGb:16,safeConcurrency:6});
  const ctx=vm.createContext(fake);
  jobScope(()=>vm.runInContext(src,ctx));
  await new Promise(setImmediate);
  controller.abort();
  now+=31000;
  await timers.get(10000)();
  assert.equal(fake.Irt('animations'),true);
  assert.equal(seen.length,2);
  for (const snapshot of seen) assert.ok(snapshot.every(v=>v===undefined));
  const pod=fake.ur.pods[0];
  pod.inflight=pod.safeConcurrency;
  assert.equal(fake.Irt('animations'),false);
  pod.inflight--;
  assert.equal(fake.Irt('animations'),true);
  await jobScope(async()=>{
    await assert.rejects(fake.fXa('a','render',async where=>{
      assert.equal(where,'pod');
      assert.deepEqual(context(),active);
      jBr.getStore().throwIfAborted();
    },'animations'),{name:'AbortError'});
  });
  assert.equal(fake.__vfStaticPod.renderGate.pending,0);
  fake._Gn=async()=>null;
  await timers.get(10000)();
  assert.equal(fake.Irt('animations'),false);
  assert.equal(fake.__vfStaticPod.view().staticRender.fresh,false);
});
