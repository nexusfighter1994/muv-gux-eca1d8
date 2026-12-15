'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {install,oldest}=require('../node/motion-aging.cjs');
const priorityV1=require('../node/motion-priority.cjs');
const {createQueue}=require('../node/home-motion-dispatch.cjs');
const t=1700000000000;
const row=(seq,seconds=1,kind='motion-home',rank='4|04|job')=>({
  priority:rank,seq,jobId:'j'+seq,queuedAtMs:t-seconds*1000,homeKind:kind,
  resourceKey:'frameshift',opKey:'custom_animation',taskClass:'animation-render'
});
const gate=(seq,seconds=121)=>({...row(seq,seconds,'motion-native'),taskClass:'animation-validation'});
function fixture(list,deny=()=>null,available=()=>50000){
  const state={waiters:list},claims=[];
  let choose=(lane,s)=>({waiter:s.waiters[0],reason:null});
  choose.__vfNativeCap=true;
  let claim=(lane,s,w)=>{assert.ok(s.waiters.includes(w));s.waiters.splice(s.waiters.indexOf(w),1);claims.push(w);};
  const getState=()=>state;
  const queue=createQueue({getState,claim:(w,s)=>{claim('render',state,w);w.scope=s;},
    getCapacity:()=>1,available,admission:()=>({admitMb:64,floorMb:512,recoveryRoom:10})});
  queue.native=()=>Promise.resolve();
  const deps={queue,getState,getContext:()=>null,scheduler:{whileAdmissionQueued:(id,fn)=>fn()},
    now:()=>t,priority:{getChoose:()=>choose,getClaim:()=>claim,setChoose:v=>choose=v,setClaim:v=>claim=v,canAdmit:deny}};
  priorityV1.install(deps);
  const api=install(deps);
  return {queue,api,deps,claims,choose:(lane='render')=>choose(lane,state,15,true).waiter,
    take:w=>claim('render',state,w,{})};
}
test('real backlog: native contract gate keeps its path and beats repeated fresh renders',()=>{
  const a=row(1),b=gate(2,15018),c=row(3,3561);
  const f=fixture([a,c,b]);
  for(let i=0;i<20;i++)assert.equal(f.choose(),b);
  assert.equal(f.api.stats().validation,0);
  assert.equal(b.homeKind,'motion-native');
  f.take(b);assert.equal(f.api.stats().validation,1);
  assert.equal(f.api.stats().maxWaitSec,15018);assert.equal(b.priority,'4|04|job');
  assert.equal(f.choose(),c);f.take(c);
  assert.equal(f.choose(),a);
});
test('Home frees old animations before younger high-ranked jobs',()=>{
  const a=row(1,1,'motion-home','4|01|a'),b=row(2,3561,'motion-home','4|20|b'),c=row(3,2425,'motion-home','4|20|c');
  const g=gate(4,15018),f=fixture([a,c,b,g]);
  for(const w of [b,c,a]){
    f.queue.drain();f.queue.drain();assert.equal(f.claims.at(-1),w);f.queue.release(w.scope,true);
  }
  assert.equal(f.api.stats().home,3);assert.equal(b.priority,'4|20|b');assert.equal(g.scope,undefined);
  assert.equal(f.claims.length,3);
});
test('eligible immediately, invalid clocks and unrecognized operations fail closed',()=>{
  assert.equal(oldest([gate(1,119),row(2,299)],false,t).seq,2);
  assert.equal(oldest([gate(1,120)],false,t).seq,1);
  assert.equal(oldest([row(1,300)],true,t).seq,1);
  for(const change of [{queuedAtMs:null},{queuedAtMs:t+1},{queuedAtMs:NaN},{resourceKey:'remotion'},{opKey:null},
    {homeKind:'motion-validation'},{taskClass:'unknown'},{priority:''},{priority:'3|01|a'}])
    assert.equal(oldest([{...row(2,900),...change}],false,t),null);
});
test('preserves actual Home floor, priority on exception, no claim or replay',()=>{
  const b=row(2,500),list=[row(1),b],f=fixture(list,()=>null,()=>0);
  f.queue.drain();assert.equal(f.claims.length,0);assert.equal(b.priority,'4|04|job');
  assert.equal(f.api.stats().home,0);assert.equal(list.length,2);
});
test('native reservation, resource cap, cooldown and post-choice RAM denial are honored',()=>{
  for(const reason of ['lane','resource','reservation','cooldown']){
    const b=gate(2),a=row(1),f=fixture([a,b],()=>reason);
    assert.equal(f.choose(),a);assert.equal(b.priority,'4|04|job');
  }
  const a=row(1),b=gate(2),f=fixture([a,b]);
  assert.equal(f.choose(),b);f.take(a);
  assert.equal(f.api.stats().validation,0);assert.equal(b.priority,'4|04|job');
});
test('same-job siblings, cancellation, unchanged nonrender lanes, rollback and extension markers',()=>{
  const a=row(1),b=gate(2);b.jobId=a.jobId;
  const list=[a,b],f=fixture(list);
  assert.equal(f.choose('siglip'),a);assert.equal(f.choose(),b);assert.equal(list[0],b);
  assert.equal(f.deps.priority.getChoose().__vfNativeCap,true);
  list.splice(0,1);assert.equal(f.choose(),a);assert.equal(list.length,1);
  assert.equal(install(f.deps),f.api);assert.equal(f.api.uninstall(),true);
  assert.equal(f.queue.motionAging,undefined);assert.equal(f.queue.motionPriority.version,1);
});
test('does not jump interactive, assembly, pinned or chunk composition on server',()=>{
  for(const rank of ['','2|00|z','3|02|a','4|00|a']){
    const a=row(1,1,'motion-home',rank);
    assert.equal(fixture([a,gate(2,2000)]).choose(),a);
  }
});
test('old custom recovery retains its original path; no conversion into fresh Home render',()=>{
  const a=row(1),b=row(2,600,'motion-native-recovery');
  assert.equal(oldest([b],true,t),null);
  const f=fixture([a,b]);assert.equal(f.choose(),b);f.take(b);
  assert.equal(b.homeKind,'motion-native-recovery');
  assert.equal(f.queue.stats().aging.home,0);
});
test('no grant restores priority and sibling order without another dispatch',async()=>{
  const a=row(1),b=gate(2);b.jobId=a.jobId;
  const list=[a,b],f=fixture(list);
  assert.equal(f.choose(),b);
  await new Promise(resolve=>setTimeout(resolve,1100));
  assert.equal(b.priority,'4|04|job');assert.equal(list[0],a);
  assert.equal(f.claims.length,0);assert.equal(f.api.stats().validation,0);
});
test('a concurrent priority refresh wins over cleanup',()=>{
  const a=row(1),b=gate(2),f=fixture([a,b]);
  assert.equal(f.choose(),b);b.priority='3|01|finishing';f.take(a);
  assert.equal(b.priority,'3|01|finishing');
});
const overlay=(seq,priority='3|15|chunk')=>({...row(seq,60,'motion-home',priority),opKey:null,taskClass:null});
test('custom recovery and render both beat chunk extras without an ordinary turn',()=>{
  const normal=overlay(1),next=overlay(2),recover=row(3,1030,'motion-native-recovery'),render=row(4,663);
  const f=fixture([normal,next,render,recover]);
  for(let i=0;i<5;i++)assert.equal(f.choose(),recover);
  assert.equal(f.api.stats().crossServer,0);
  f.take(recover);assert.equal(recover.priority,'4|04|job');
  assert.equal(f.choose(),render);f.take(render);
  assert.equal(f.api.stats().crossServer,2);
  assert.equal(f.api.stats().recovery,1);
  assert.equal(f.choose(),normal);f.take(normal);
  assert.equal(f.choose(),next);
});
test('Home: animations beat chunk extras, never take native recoveries',()=>{
  const a=overlay(1),b=overlay(2),c=row(3,663),d=row(4,603),r=row(5,1030,'motion-native-recovery');
  const f=fixture([a,b,c,d,r]);
  for(const w of [c,d,a,b]){
    f.queue.drain();f.queue.drain();assert.equal(f.claims.at(-1),w);f.queue.release(w.scope,true);
  }
  assert.equal(f.api.stats().crossHome,2);assert.equal(r.scope,undefined);
  assert.equal(c.priority,'4|04|job');
});
test('no crossing against interactive, assembly, pins or other resources',()=>{
  for(const rank of ['','2|00|z','3|00|pinned','4|00|pinned']){
    const a=overlay(1,rank),b=row(2,901),f=fixture([a,b]);
    assert.equal(f.choose(),a);
    f.queue.drain();assert.equal(f.claims[0],a);
  }
  for(const alt of [{resourceKey:'remotion'},{opKey:'custom_animation'},{homeKind:'motion-validation'}]){
    const a={...overlay(1),...alt};
    assert.equal(fixture([a,row(2,901)]).choose(),a);
  }
  const a=overlay(1),fresh=row(2,1);assert.equal(fixture([a,fresh]).choose(),fresh);
});
test('native reservation, denial and clock checks are not weakened by cross-phase aging',()=>{
  const a=overlay(1),b=row(2,700),f=fixture([a,b],()=> 'reservation',()=>0);
  assert.equal(f.choose(),a);f.queue.drain();
  assert.equal(f.claims.length,0);assert.equal(b.priority,'4|04|job');
  assert.equal(f.api.stats().crossServer,0);assert.equal(f.api.stats().crossHome,0);
});
test('orphaned pre-fix animation-render waiters use original lane, identity and deadline',()=>{
  const a=overlay(1),b={...row(2,901),opKey:null},copy={...b};
  const f=fixture([a,b]);
  assert.equal(f.choose(),b);
  f.take(b);assert.deepEqual(b,copy);
  assert.equal(f.api.stats().legacy,1);
  const h=fixture([a,b]);h.queue.drain();
  assert.equal(h.claims[0],b);assert.equal(b.scope.opKey,null);
  assert.equal(h.api.stats().legacy,1);
  for(const alt of [{opKey:'overlay'},{taskClass:null},{taskClass:'animation-validation'},
    {resourceKey:'remotion'},{homeKind:'motion-native-recovery'}]){
    const w={...copy,...alt};
    assert.equal(fixture([a,w]).choose(),a);
  }
});
const native=(seq,seconds=33731)=>({...row(seq,seconds,'motion-native'),opKey:null,taskClass:null});
test('32 unlabelled native waiters progress despite an uninterrupted stream of overlays',()=>{
  const all=Array.from({length:32},(_,i)=>native(i+1,33731-i)),list=[overlay(50),...all];
  const f=fixture(list);
  for(const w of all){
    assert.equal(f.choose(),w);f.take(w);
    assert.equal(w.priority,'4|04|job');assert.equal(w.homeKind,'motion-native');
    assert.equal(w.opKey,null);assert.equal(w.scope,undefined);
  }
  assert.equal(f.api.stats().nativeExtra,32);assert.equal(f.choose().seq,50);
});
test('strict custom priority for fresh work, including native validation, during refills',()=>{
  const work=[gate(11,1),row(12),row(13),row(14),row(15)],a=overlay(20),f=fixture([a,...work]);
  for(const w of work){assert.equal(f.choose(),w);f.take(w);}
  assert.equal(f.choose(),a);
  const b=overlay(21),h=fixture([b,...work.slice(1)]);
  for(const w of work.slice(1)){
    h.queue.drain();assert.equal(h.claims.at(-1),w);h.queue.release(w.scope,true);
  }
  assert.equal(h.api.stats().crossHome,4);
});
test('fresh 3D gets immediate priority; native route respects denials and never moves to Home',()=>{
  const fresh=native(2,0);
  assert.equal(fixture([overlay(1),fresh]).choose(),fresh);
  for(const delta of [{queuedAtMs:t+1},{queuedAtMs:NaN},{priority:'4|21|j'},
    {taskClass:'map'},{opKey:'overlay'},{homeKind:'motion-home'},{homeKind:'motion-native-recovery'},
    {resourceKey:'geomap'}]){
    const a=overlay(1),b={...native(2),...delta};
    assert.equal(fixture([a,b]).choose(),a);
  }
  const a=overlay(1),b=native(2),f=fixture([a,b],()=> 'resource');
  assert.equal(f.choose(),a);assert.equal(b.priority,'4|04|job');
  assert.equal(f.api.stats().nativeExtra,0);f.queue.drain();assert.equal(f.claims[0],a);
  assert.equal(b.scope,undefined);
});
test('3D and regular custom work share arrival order and never displace a pin',()=>{
  const pin=overlay(1,'4|00|pin'),z=native(2),a=overlay(3),work=[row(4),row(5),row(6),row(7)];
  const f=fixture([pin,a,z,...work]);assert.equal(f.choose(),pin);f.take(pin);
  for(const w of [z,...work]){
    for(let i=0;i<5;i++)assert.equal(f.choose(),w);
    f.take(w);
  }
  assert.equal(f.api.stats().nativeExtra,1);assert.equal(f.choose(),a);
});
test('a reservation alone does not leave a free slot idle for lower ranked custom work',()=>{
  const a=overlay(1,'4|01|ordinary'),b=row(2),f=fixture([a,b]);
  f.api.uninstall();
  const choose=()=>({waiter:null,reason:'reservation'});
  f.deps.priority.setChoose(choose);const api=install({...f.deps,initial:{home:23}});
  assert.equal(f.choose(),b);f.take(b);assert.equal(api.stats().home,23);
  assert.equal(api.version,7);assert.equal(api.uninstall(),true);
  assert.equal(f.deps.priority.getChoose(),choose);
});
test('one Home drain fills several places with custom work before extras, keeping original ranks',()=>{
  const a=overlay(1),b=row(2),c=row(3),d=row(4),list=[a,b,c,d],f=fixture(list);
  let capacity=3;
  const q=createQueue({getState:()=>({waiters:list}),getCapacity:()=>capacity,available:()=>50000,
    admission:()=>({admitMb:64,floorMb:512,recoveryRoom:10}),claim:w=>f.take(w)});
  q.native=()=>Promise.resolve();
  const deps={...f.deps,queue:q};f.api.uninstall();f.queue.motionPriority.uninstall();
  priorityV1.install(deps);install(deps);q.drain();
  assert.deepEqual(f.claims,[b,c,d]);assert.deepEqual(list,[a]);
  assert.ok(f.claims.every(w=>w.priority==='4|04|job'));
});
test('non-custom recovery, validation and probe are not confused with native 3D',()=>{
  for(const taskClass of ['animation-probe','animation-repair','animation-validation']){
    const b={...row(2,0,'motion-native'),taskClass},a=overlay(1);
    assert.equal(fixture([a,b]).choose(),b);
    assert.equal(fixture([a,{...b,opKey:'unrelated'}]).choose(),a);
  }
});
test('live shape: a native contract check and Home recovery cannot sit behind 182 3D starts',()=>{
  const batch=Array.from({length:182},(_,i)=>native(i+100,i<42?3632:1632));
  const check=gate(2,2684),recover=row(3,248,'motion-native-recovery'),home=row(4,399);
  const f=fixture([overlay(1),...batch,home,check,recover]);
  for(const w of [check,recover,batch[0]]){
    for(let i=0;i<6;i++)assert.equal(f.choose(),w);
    f.take(w);
  }
  assert.equal(f.api.stats().validation,1);assert.equal(f.api.stats().recovery,1);
  assert.equal(f.api.stats().nativeExtra,1);
  assert.equal(f.api.stats().finishStreak,0);
  f.queue.drain();assert.equal(f.claims.at(-1),home);
});
test('a stream of native checks still leaves every third contested start for bulk animation',()=>{
  const group=[gate(2,3),gate(3,2),gate(4,1)],z=native(5,4000),h=row(6,4100);
  const f=fixture([overlay(1),z,h,...group]);
  for(const w of [group[0],group[1],h,group[2],z]){assert.equal(f.choose(),w);f.take(w);}
});
test('only actual server grants advance the finish streak, not previews, failed admission or Home',()=>{
  const a=overlay(1),b=gate(2,0),z=native(3,901),h=row(4,3);
  let deny=true;
  const f=fixture([a,z,b,h],(_,id)=>deny&&id===b.jobId?'reservation':null);
  assert.equal(f.choose(),z);assert.equal(b.priority,'4|04|job');
  deny=false;assert.equal(f.choose(),b);assert.equal(f.api.stats().finishStreak,0);
  f.take(b);assert.equal(f.api.stats().finishStreak,1);
  f.queue.drain();assert.equal(f.claims.at(-1),h);assert.equal(f.api.stats().finishStreak,1);
  assert.equal(f.choose(),z);f.take(z);assert.equal(f.api.stats().finishStreak,0);
});
test('a selected same-job check beats older siblings, then restores order if another winner commits',()=>{
  const a=overlay(1),z=native(2,600),b=gate(3,1);b.jobId=z.jobId;
  const list=[a,z,b],f=fixture(list);
  assert.equal(f.choose(),b);assert.equal(list[1],b);
  f.take(a);assert.deepEqual(list,[z,b]);assert.equal(f.api.stats().finishStreak,0);
  assert.equal(b.priority,'4|04|job');
});
test('unmarked Home recoveries with a real live lease get deadline protection, not plain overlays',()=>{
  for(const [age,boost] of [[899,false],[900,true],[3599,true],[3600,false]]){
    const r={...row(2,age,'motion-native-recovery'),taskClass:null,opKey:null,quality:null};
    const z=native(3,4000),f=fixture([overlay(1),z,r]);
    assert.equal(f.choose(),boost?r:z);
    if(boost){
      f.take(r);assert.equal(f.api.stats().guardedRecovery,1);
      assert.equal(r.homeKind,'motion-native-recovery');assert.equal(r.opKey,null);
    }
  }
});
test('rank 3 chunk recovery gets a bounded native turn behind a continuous Home backlog',()=>{
  for(const [age,boost] of [[899,false],[900,true],[3444,true],[3599,true],[3600,false]]){
    const a=overlay(1,'3|03|first'),r={...overlay(2,'3|03|chunk'),homeKind:'motion-native-recovery',queuedAtMs:t-age*1000};
    const f=fixture([a,r]);
    assert.equal(oldest([r],true,t),null);
    assert.equal(f.choose(),boost?r:a);
    assert.equal(f.api.stats().guardedRecovery,0);
    if(boost){
      f.take(r);
      assert.equal(r.priority,'3|03|chunk');assert.equal(r.homeKind,'motion-native-recovery');
      assert.equal(f.api.stats().guardedRecovery,1);assert.equal(f.choose(),a);
    }
  }
});
test('rank 3 guard respects pins, admission refusals, labels and priority bands',()=>{
  const r={...overlay(2,'3|03|chunk'),homeKind:'motion-native-recovery',queuedAtMs:t-3100000};
  for(const patch of [{priority:'3|00|pin'},{priority:'3|21|late'},{priority:'2|03|urgent'},
    {taskClass:'map'},{opKey:'overlay'},{resourceKey:'remotion'},{homeKind:'motion-native'}]){
    assert.equal(oldest([{...r,...patch}],false,t),null);
  }
  const pin=overlay(1,'3|00|pin'),a=overlay(3);
  assert.equal(fixture([pin,r]).choose(),pin);
  assert.equal(fixture([a,r],()=> 'reservation').choose(),a);
  assert.equal(r.priority,'3|03|chunk');
});
test('natural native check grants count too, and restart-free updates keep the counters',()=>{
  const a=gate(1,7),b=gate(2,6),c=gate(3,5),z=native(4,60),f=fixture([a,b,c,z]);
  for(const w of [a,b]){assert.equal(f.choose(),w);f.take(w);}
  assert.equal(f.api.stats().finishStreak,2);
  const initial=f.api.stats();assert.equal(f.api.uninstall(),true);
  const api=install({...f.deps,initial});assert.equal(f.choose(),z);f.take(z);
  assert.equal(api.stats().finishStreak,0);assert.equal(f.choose(),c);
});
test('chunk recoveries with existing deadlines are not fresh extras, even before 15 minutes',()=>{
  const r={...overlay(1,'3|02|chunk'),homeKind:'motion-native-recovery'};
  const batch=Array.from({length:76},(_,i)=>native(i+10,9500));
  const f=fixture([r,...batch,row(2,400)]);
  assert.equal(f.choose(),r);f.take(r);
  assert.equal(f.api.stats().nativeExtra,0);
  assert.equal(f.choose(),batch[0]);
});
test('native 3D switch stops promotions, not native execution or regular animations',()=>{
  const path=require.resolve('../node/motion-aging.cjs'),cached=require.cache[path];
  const previous=process.env.VIDFORGE_THREE_D;
  try{
    for(const value of ['0','off',' NO ','False']){
      process.env.VIDFORGE_THREE_D=value;
      delete require.cache[path];
      const mod=require(path),a=overlay(1),z=native(2,9000),h=row(3,1),f=fixture([a,z,h]);
      assert.equal(f.api.uninstall(),true);
      const api=mod.install(f.deps);
      assert.equal(api.threeDOff,true);assert.equal(f.choose(),h);f.take(h);
      assert.equal(f.choose(),a);f.take(a);
      assert.equal(f.choose(),z);f.take(z);
      assert.equal(api.stats().nativeExtra,0);
    }
  }finally{
    require.cache[path]=cached;
    if(previous===undefined)delete process.env.VIDFORGE_THREE_D;else process.env.VIDFORGE_THREE_D=previous;
  }
});
