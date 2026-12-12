'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {forOrbit,wrap}=require('../node/planet-orbit.cjs');
const input = Object.freeze({world:Object.freeze({stage:'space',mode:'persistent_world',id:'w',
  subjects:[{id:'p',prop:'planet'},{id:'r',prop:'rocket'}]}),
  beat:Object.freeze({world:'w',subject:'p',location:'overview',action:'hold'}),timing:{frames:91}});
test('static planet moves off launch pad without changing stored beat, timing or props',()=>{
  const fn=wrap(x=>({meta:{location:x.beat.location},x}));
  assert.equal(wrap(fn),fn);
  for (const action of ['hold','spin','highlight','reveal']) {
    const src=action==='hold'?input:{...input,beat:{...input.beat,action}};
    const {meta,x}=fn(src);
    assert.deepEqual(meta,{location:'high_orbit',requestedLocation:'overview'});
    assert.equal(x.timing,src.timing);
    assert.equal(x.world,src.world);
    assert.deepEqual(x.beat,{...src.beat,location:'high_orbit'});
    assert.equal(src.beat.location,'overview');
  }
  assert.equal(fn.adjustments,4);
});
test('launch, travel, other subjects or stages and adjusted beats remain native',()=>{
  for(const beat of [{subject:'r'},{world:'unknown'},{location:'launch_pad'},{location:'high_orbit'},{action:'fly'}]){
    const x={...input,beat:{...input.beat,...beat}};
    assert.equal(forOrbit(x),x);
  }
  for(const world of [{stage:'earth'},{mode:'other'},{subjects:[]},{id:undefined}]){
    const x={...input,world:{...input.world,...world}};
    assert.equal(forOrbit(x),x);
  }
});
function setup(mode='active'){
  const vm=require("vm"),src=fs.readFileSync(require('node:path').join(__dirname,'../node/static-pod-hot.js'),'utf8');
  let cfg={enabled:true,host:'192.0.2.1',slots:32,vcpu:6,vramGb:16,reenableRender:true,renderTimeoutFactor:4},calls=[],job=null,loop,now=Date.parse('2026-01-01');
  const credit={at:"2026-01-01",instanceStatus:'active',remainingUsd:19.79,limitUsd:3,hourlyUsd:0.471};
  const readFileSync=f=>f.endsWith("credit.json")?JSON.stringify(credit):f.endsWith('pod.json')?JSON.stringify(cfg):'TEST-ONLY';
  const fake={require:(n)=>({readFileSync}),fetch:async(url,o)=>{calls.push([new URL(url).protocol,!!o.headers.Authorization]);return {ok:true,json:async()=>({status:"healthy",ffmpeg:{gpu:{ready:true,h264_nvenc:true}}})}},setInterval:f=>{loop=f;return {}},clearInterval(){},process:{_getActiveHandles:()=>[]},URL,AbortSignal,Date:class extends Date {static now(){return now}},vce:()=>'',wt:()=>{},hW:()=>{},Hlo:(e,t,s,o)=>o.timeoutMs,WGn:(e)=>({podId:e}),b7:{fflow:8000},ur:{pods:[],waiters:[]},Du:()=>({gpuFfmpegEnabled:true}),YYa:()=>{},MYa:()=>{},Dl:()=>{},IVt:()=>{},J2:()=>{},kVt:()=>{},HGn:async()=>{},xrt:()=>'dummy',ge:()=>new Date().toISOString(),R3:v=>Math.max(1,Math.floor((v-4)/2)),LM:p=>Math.min(p.safeConcurrency,(p.vramGb-4)/2),zGn:async()=>({ffmpeg:{gpu:{safe_concurrency:6}}})};

  credit.instanceStatus=mode;
  const info={status:'healthy',concurrency:2,running:0,queued:0};
  let probe;
  const timer=fake.setInterval;
  fake.setInterval=(f,t)=>{if(t===10000){probe=f;return {}}return timer(f)};
  fake.Irt=w=>w!=='disabled';
  fake._Gn=async()=>info;
  fake.fXa=(job,label,work)=>work('pod');
  let native=0, retired=0;
  fake.SVt=p=>p.state==='ready';
  fake.hW=async()=>++native;
  fake.XYa=p=>{retired++;fake.ur.pods=fake.ur.pods.filter(x=>x!==p);};
  fake.Hlo=(e,t,s,o)=>({s,o});
  const install=()=>vm.runInNewContext(src,fake);
  const wait=()=>new Promise(r=>setImmediate(r));
  const tick=async(ms=60000)=>{now+=ms;loop();await wait();};
  install();
  return {fake,cfg,credit,calls,install,wait,tick,info,probe:()=>probe(),retired:()=>retired};
}
test('drain denies new work, permits active lease, detaches only on idle; no more health requests',async()=>{
  const {fake,cfg,credit,calls,wait,tick,retired}=setup();
  await wait();
  const p=fake.ur.pods[0],url='http://'+cfg.host+':8001/';
  assert.ok(fake.SVt(p));
  p.inflight=1;
  credit.remainingUsd=3.45;
  await tick();
  assert.equal(fake.SVt(p),false);
  assert.ok(fake.SVt({id:'other',state:'ready'}));
  assert.equal(retired(),0);
  assert.equal((await fake.hW(url)).port,'8001');
  p.activeLeases=new Set([1]);p.inflight=0;
  await tick();assert.equal(retired(),0);
  p.activeLeases.clear();await tick();
  assert.equal(retired(),1);
  credit.instanceStatus='gone';await tick();
  assert.equal(calls.length,1);
  await assert.rejects(fake.hW(url.toUpperCase()),/no longer verified/);
  assert.equal(await fake.hW('https://other.invalid'),1);
});
test('no boot on absent instance, stale, invalid or exhausted credit',async()=>{
  const {fake,credit,tick,calls}=setup('gone');
  await tick();
  credit.instanceStatus='active';credit.remainingUsd=3;await tick();
  credit.remainingUsd=null;await tick();
  credit.remainingUsd=10;await tick(25*60000);
  assert.equal(calls.length,0);assert.equal(fake.ur.pods.length,0);
});
test('bounded static timeout once; native pods, spec defaults and caller objects unchanged',async()=>{
  const {fake,cfg,wait,install}=setup();
  await wait();install();await wait();
  const e={renderBaseUrl:'http://'+cfg.host+':8002'},opts=Object.freeze({}),spec=Object.freeze({});
  const result=fake.Hlo(e,'remotion',spec,opts);
  assert.equal(result.s,spec);assert.equal(result.o,opts);
  assert.equal(fake.Hlo(e,'other',spec,opts).o,opts);
  assert.equal(fake.Hlo({renderBaseUrl:'https://example.invalid'},'remotion',spec,opts).o,opts);
  assert.equal(fake.Hlo(e,'remotion',{timeoutMs:100000},{timeoutMs:100000}).o.timeoutMs,400000);
});
test('32 shared slots, two browsers: no pileup even on simultaneous arrival; FFmpeg unaffected',async()=>{
  const {fake,wait,probe,info,tick,install}=setup();await wait();await tick();
  const p=fake.ur.pods[0];p.capabilities={render:true};
  assert.equal(p.safeConcurrency,32);
  info.running=2;info.queued=36;await probe();
  assert.equal(fake.Irt('animations'),false);
  assert.equal(fake.Irt('infographics'),false);
  assert.ok(fake.Irt('brollAnalysis') && fake.Irt('siglip') && fake.Irt('compositions'));
  assert.equal(fake.Irt('disabled'),false);
  info.running=0;info.queued=0;await probe();
  const finish=[];const seen=new Set();
  const promises=Array.from({length:40},(_,i)=>fake.fXa(i,'render',where=>{
    assert.ok(!seen.has(i));seen.add(i);
    if(where==='pod')return new Promise(r=>finish.push(()=>r('remote')));
    return 'local';
  },i%2?'animations':'infographics'));
  assert.equal(finish.length,2);
  install();await wait();await probe();
  assert.equal(fake.Irt('animations'),false);
  finish.forEach(f=>f());
  const result=await Promise.all(promises);
  assert.equal(result.filter(x=>x==='local').length,38);
  assert.equal(seen.size,40);
  assert.equal(fake.__vfStaticPod.view().staticRender.pending,0);
  info.running=1;await probe();
  assert.ok(fake.Irt('animations'));
  await assert.rejects(fake.fXa(50,'render',()=>{throw Error('failure')},'animations'),/failure/);
  assert.equal(fake.__vfStaticPod.view().staticRender.pending,0);
  assert.equal(fake.Irt('animations'),false);
});
test('stale or malformed health cannot advertise browser slots, stock pods unaffected',async()=>{
  const {fake,wait,info,probe,tick}=setup();await wait();await tick();
  const p=fake.ur.pods[0];p.capabilities={render:true};
  await probe();assert.equal(fake.Irt('animations'),true);
  await tick(26000);assert.equal(fake.Irt('animations'),false);
  info.queued=null;await probe();assert.equal(fake.Irt('animations'),false);
  fake._Gn=()=>Promise.reject(Error('offline'));await probe();
  assert.equal(fake.Irt('animations'),false);
  fake.ur.pods=[{id:'ordinary',state:'ready'}];
  assert.equal(fake.Irt('animations'),true);
});
