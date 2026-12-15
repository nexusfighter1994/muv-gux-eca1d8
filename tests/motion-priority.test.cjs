'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {install}=require('../node/motion-priority.cjs');
const {createQueue}=require('../node/home-motion-dispatch.cjs');
const row=(seq,k='plain',priority='4|01',jobId='j'+seq)=>({
  jobId,seq,priority,resourceKey:'frameshift',homeKind:k==='recovery'?'motion-native-recovery':'motion-home',
  opKey:k==='custom'?'custom_animation':null
});
function fixture(list,ctx,opts={}){
  const state={waiters:list},picks=[];
  const canAdmit=(lane,id,limit,res,p)=>opts.denied?.[id]||null;
  let choose=(lane,s)=>({waiter:s.waiters.find(w=>!opts.denied?.[w.jobId])||null,reason:null});
  if(opts.siglip)choose.__vfNativeCap=true;
  let claim=(lane,s,w)=>{s.waiters.splice(s.waiters.indexOf(w),1);picks.push(w);};
  const getState=()=>state;
  const queue=createQueue({getState,claim:(w,s)=>{claim('render',state,w);w.scope=s;},
    getCapacity:()=>1,available:()=>opts.ram??20000,admission:()=>({admitMb:64,floorMb:512,recoveryRoom:10})});
  queue.native=opts.native||(()=>Promise.resolve());
  const scheduler={whileAdmissionQueued:opts.track||((id,fn)=>fn())};
  const deps={queue,getState,getContext:()=>ctx,scheduler,priority:{getChoose:()=>choose,getClaim:()=>claim,
    setChoose:v=>choose=v,setClaim:v=>claim=v,canAdmit}};
  const api=install(deps);
  const next=()=>choose('render',state,15,true).waiter;
  const take=(w=next())=>{claim('render',state,w,{});return w;};
  return {api,deps,queue,next,take,picks,other:()=>choose('ffmpeg',state,9,true).waiter};
}
test('real grants only, recoveries then animations, every third turn goes to normal queue',()=>{
  const a=row(1),b=row(2,'custom'),c=row(3,'recovery','4|02'),d=row(4,'recovery','4|03');
  const f=fixture([a,b,c,d]);
  for(let i=0;i<20;i++)assert.equal(f.next(),c);
  assert.equal(f.api.stats().recovery,0);
  assert.deepEqual([f.take(),f.take(),f.take(),f.take()],[c,b,a,d]);
  assert.equal(f.api.stats().ordinaryTurns,1);
});
test('no change for protected work, non-render lanes, invalid labels or validation',()=>{
  for(const p of ['', '2|00','3|02','unknown']){
    const a=row(1,'plain',p);
    const f=fixture([a,row(2,'recovery')]);
    assert.equal(f.next(),a);
  }
  const a=row(1);
  const f=fixture([a,{...row(2,'custom'),taskClass:'animation-validation'},
    {...row(3,'custom'),homeKind:'motion-validation'},{...row(4,'custom'),resourceKey:'remotion'},row(5,'custom')]);
  assert.equal(f.other(),a);assert.equal(f.take().seq,5);
  assert.equal(f.take(),a);
});
test('caps, reservations and cooldown cannot be bypassed; fair-share override counts no promotion',()=>{
  for(const reason of ['lane','resource','reservation','cooldown']){
    const a=row(1),b=row(2,'recovery'),c=row(3,'custom');
    const f=fixture([a,b,c],null,{denied:{j2:reason}});
    assert.equal(f.next(),reason==='reservation'?c:a);f.take(a);
    assert.equal(f.api.stats().animation,0);
  }
});
test('the native same-job RAM pass sees the promoted sibling, and can still skip it',()=>{
  const a=row(1),b=row(2,'custom','4|01',a.jobId),list=[a,b];
  const f=fixture(list);
  assert.equal(f.next(),b);assert.equal(list[0],b);
  assert.equal(f.take(a),a);assert.equal(f.api.stats().animation,0);
});
test('Home respects the real capacity and staging gate and restores ranks on each turn',()=>{
  const a=row(1),b=row(2,'custom','4|03'),c=row(3,'custom','4|04'),d=row(4,'custom','4|04');
  const f=fixture([a,b,c,d]);
  for(const w of [b,c,a,d]){
    f.queue.drain();f.queue.drain();assert.equal(f.picks.at(-1),w);
    f.queue.release(w.scope,true);
  }
  assert.equal(b.priority,'4|03');assert.equal(f.api.stats().homeAnimation,2);
  assert.equal(f.api.stats().homeOrdinaryTurns,1);assert.equal(f.api.stats().animation,0);
  const blocked=fixture([a,b],null,{ram:64});blocked.queue.drain();
  assert.equal(b.priority,'4|03');assert.equal(blocked.picks.length,0);
});
test('aborted pre-admission gets exactly one balanced wait, no replay, original rejection',async()=>{
  const ctx={jobId:'j1',leases:new Map([['animationSegment',{}]])};
  const a=row(1);let calls=0,waits=0,reject;
  const f=fixture([a],ctx,{native(){calls++;a.scope.phase='native-wait';a.scope.recovering=true;
    return new Promise((ok,no)=>{reject=no;});},
    async track(id,fn){waits++;try{return await fn();}finally{waits--;}}});
  f.queue.drain();ctx.leases.set('render',{boosted:a.scope});
  const result=f.queue.native();assert.equal(waits,1);
  reject(Error('cancelled'));await assert.rejects(result,/cancelled/);
  assert.equal(waits,0);assert.equal(calls,1);assert.equal(f.api.stats().preWaiting,0);
});
test('a different native winner leaves the sibling order intact for regular turns',()=>{
  const a=row(1),b=row(2,'custom','4|01',a.jobId),c=row(3),list=[a,c,b];
  const f=fixture(list);
  assert.equal(f.next(),b);f.take(c);
  b.opKey=null;
  assert.equal(f.next(),a);
});
test('SigLIP guard remains visible when installed first',()=>{
  const f=fixture([],null,{siglip:true});
  assert.equal(f.deps.priority.getChoose().__vfNativeCap,true);
});
test('accounting ends at real native admission before the callback completes',async()=>{
  const ctx={jobId:'j1',leases:new Map([['animationSegment',{}]])};
  const a=row(1);let finish;
  const f=fixture([a],ctx,{native(){a.scope.phase='native-wait';a.scope.recovering=true;
    return new Promise(ok=>{finish=ok;});}});
  f.queue.drain();ctx.leases.set('render',{boosted:a.scope});
  const p=f.queue.native();assert.equal(f.api.stats().preWaiting,1);
  a.scope.phase='native';
  await new Promise(resolve=>setTimeout(resolve,110));
  assert.equal(f.api.stats().preWaiting,0);finish('ok');assert.equal(await p,'ok');
});
test('idempotent and removable',()=>{
  const a=row(1),b=row(2,'custom');const f=fixture([a,b]);
  assert.equal(install(f.deps),f.api);assert.equal(f.next(),b);
  assert.equal(f.api.uninstall(),true);assert.equal(f.next(),a);
});
