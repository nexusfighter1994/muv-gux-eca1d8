'use strict';
// Rank the original waiter only. Never change its execution path or lease.
function type(w){
  if(w?.resourceKey!=='frameshift'||w.opKey!=='custom_animation'||!/^4\|\d\d(?:\||$)/.test(w.priority))return;
  if(['animation-validation','animation-repair','animation-probe'].includes(w.taskClass)&&w.homeKind==='motion-native')return 'validation';
  if(w.homeKind==='motion-native-recovery')return 'recovery';
  if(w.taskClass==='animation-render'&&['motion-home','motion-native'].includes(w.homeKind))return 'render';
}
// The old pod-rescue timer lost opKey but retained the unique animation-render
// task class. Only order the original waiter; never synthesize its missing scope.
function legacy(w){
  return w?.opKey===null&&w.resourceKey==='frameshift'&&w.taskClass==='animation-render'&&
    w.homeKind==='motion-home'&&/^4\|\d\d\|/.test(w.priority);
}
// 3D runRender calls run(jobId,"frameshift",callback) without any labels.
// Track this shape separately: it isn't proof of a delivered 3D scene.
const threeDOff=/^(0|false|off|no)$/i.test(String(process.env.VIDFORGE_THREE_D??'').trim());
function classify(w,home,now,includeLegacy){
  if(!Number.isSafeInteger(w.queuedAtMs)||w.queuedAtMs<=0||w.queuedAtMs>now||
     pinned(w)||(home&&w.homeKind!=='motion-home'))return;
  // Let already admitted 3D work drain in native order when the feature is off.
  if(!threeDOff&&!home&&w.resourceKey==='frameshift'&&w.homeKind==='motion-native'&&
     w.taskClass==null&&w.opKey==null&&w.quality==null&&/^4\|(0[1-9]|1\d|20)\|/.test(w.priority))return 'nativeExtra';
  // An unlabelled Home recovery already owns a scope with a 60-minute deadline.
  // Chunk recoveries keep rank 3, segment recoveries rank 4. Neither is fresh work.
  if(!home&&w.resourceKey==='frameshift'&&w.homeKind==='motion-native-recovery'&&
     w.taskClass==null&&w.opKey==null&&/^[34]\|(0[1-9]|1\d|20)\|/.test(w.priority)&&
     now-w.queuedAtMs>=15*60*1000&&now-w.queuedAtMs<60*60*1000)return 'guardedRecovery';
  return type(w)||(includeLegacy&&legacy(w)?'render':null);
}
function byAge(a,b){return a.queuedAtMs-b.queuedAtMs||a.seq-b.seq;}
function oldest(list,home,now,includeLegacy=false){
  let pick=null;
  for(const w of list)if(classify(w,home,now,includeLegacy)&&(!pick||byAge(w,pick)<0))pick=w;
  return pick;
}
function finishing(k){return k==='validation'||k==='recovery'||k==='guardedRecovery';}
// One large native 3D batch must not occupy the head for the lifetime of a
// validation or a recovery. Only actual native grants consume a turn.
function serverOrder(list,at,streak){
  let finish=null,bulk=null;
  for(const w of list){
    const k=classify(w,false,at,true);
    if(!k)continue;
    if(finishing(k)){
      if(!finish||byAge(w,finish)<0)finish=w;
    }else if(!bulk||byAge(w,bulk)<0)bulk=w;
  }
  return streak>=2?[bulk,finish]:[finish,bulk];
}
// Unlabelled chunk work can refill every Frameshift slot indefinitely.
// Share only these turns, never assembly, interactive, pinned or other resources.
function chunkExtra(w){
  return w?.resourceKey==='frameshift'&&w.opKey==null&&w.taskClass==null&&
    ['motion-home','motion-native'].includes(w.homeKind)&&
    /^3\|(0[1-9]|1\d|20)\|/.test(w.priority);
}
function pinned(w){return /^([34])\|00\|/.test(w.priority);}
function install({queue,getState,priority,now=Date.now,initial}){
  if(queue.motionAging)return queue.motionAging;
  const choose=priority.getChoose(),claim=priority.getClaim(),drain=queue.drain,stats=queue.stats;
  if(queue.motionPriority?.version!==1||![choose,claim,drain,stats,priority.canAdmit,priority.setChoose,
    priority.setClaim,getState,queue.motionPriority.stats].every(f=>typeof f==='function'))throw Error('Motion aging dependencies missing');
  const metrics={validation:0,render:0,recovery:0,home:0,maxWaitSec:0,homeTurns:0,serverTurns:0,
    crossHome:0,crossServer:0,legacy:0,nativeExtra:0,guardedRecovery:0,finishStreak:0};
  for(const key of Object.keys(metrics)){
    if(Number.isSafeInteger(initial?.[key])&&initial[key]>=0)metrics[key]=initial[key];
  }
  let homePicks=null,serverPick=null,inside=false,homeCross=false;
  function account(key,w){
    if(legacy(w)||w.opKey===null&&w.taskClass==='animation-render'&&homePicks?.has(w))metrics.legacy++;
    metrics[key]++;metrics.maxWaitSec=Math.max(metrics.maxWaitSec,Math.round((now()-w.queuedAtMs)/1000));
  }
  function restore(){
    if(!serverPick)return;
    const {w,saved,rank,list,before,after,prev,timer}=serverPick;
    clearTimeout(timer);
    serverPick=null;
    // Do not undo a job-priority refresh or a cancellation during the RAM check.
    if(w.priority===rank)w.priority=saved;
    if(!before)return;
    const i=list.indexOf(w),a=list.indexOf(after),j=a<0?list.indexOf(prev)+1:a;
    if(i>=0&&list[i+1]===before&&j>i+1){list.splice(i,1);list.splice(j-1,0,w);}
  }
  function agedChoose(lane,state,limit){
    if(lane!=='render')return choose.apply(this,arguments);
    restore();
    const base=choose.apply(this,arguments);
    const list=state.waiters;
    // The inner segment boost may already have skipped a pinned bucket.
    if(base?.waiter?.priority?.startsWith('4|')&&!pinned(base.waiter)){
      const pin=list.find(a=>a.resourceKey==='frameshift'&&a.priority?.startsWith('4|00|')&&
        priority.canAdmit(lane,a.jobId,limit,a.resourceKey,a.priority)===null);
      if(pin)return {waiter:pin,reason:null};
    }
    const head=base?.waiter||(base?.reason==='reservation'?list[0]:null);
    const cross=chunkExtra(head);
    if(!head||pinned(head)||(!cross&&!head.priority?.startsWith('4|')))return base;
    const at=now(),rank=cross?'3|00|~aged':'4|00|!aged';
    const w=serverOrder(list,at,metrics.finishStreak).find(item=>item&&
      (item===base.waiter||priority.canAdmit(lane,item.jobId,limit,item.resourceKey,rank)===null));
    if(!w||w===base.waiter)return base;
    const saved=w.priority,k=classify(w,false,at,true);
    // Raise only the waiter's rank for this admission. All native limits and
    // earlier phases still apply, including the native recheck after RAM.
    w.priority=rank;
    serverPick={w,saved,rank,list,k,cross};
    try{
      // RAM denial can exit a pump without a grant. Never leave a temporary
      // rank behind until another job arrives. Later native rechecks still win.
      const current=serverPick;
      current.timer=setTimeout(()=>{if(serverPick===current)restore();},1000);
      current.timer.unref?.();
      const i=list.indexOf(w),j=list.findIndex(a=>a.jobId===w.jobId);
      if(j>=0&&i>j){
        // Native RAM admission walks same-job siblings in array order.
        serverPick.before=list[j];serverPick.after=list[i+1];serverPick.prev=list[i-1];
        list.splice(i,1);list.splice(j,0,w);
      }
      return {waiter:w,reason:null};
    }catch(error){restore();throw error;}
  }
  if(choose.__vfNativeCap)agedChoose.__vfNativeCap=true;
  function agedDrain(){
    if(inside)return drain.apply(this,arguments);
    const list=getState().waiters;
    // A pin stays ahead of the inner synchronous '4!' Home boost.
    const pins=list.filter(a=>a.resourceKey==='frameshift'&&a.homeKind==='motion-home'&&
      a.priority?.startsWith('4|00|')).map(a=>[a,a.priority]);
    const at=now();
    const picks=list.filter(w=>classify(w,true,at,true)).sort(byAge);
    let cross=false;
    if(picks.length)for(const a of list){
      if(a.resourceKey!=='frameshift'||!['motion-home','motion-candidate','motion-validation'].includes(a.homeKind))continue;
      if(pinned(a)){picks.length=0;break;}
      if(a.priority?.startsWith('3|')){
        if(!chunkExtra(a)){picks.length=0;break;}
        cross=true;
      }
    }
    inside=true;homePicks=new Map(picks.map(w=>[w,w.priority]));homeCross=cross;
    try{
      for(const [a,rank] of pins)a.priority='4 '+rank;
      // One synchronous drain may fill several slots before returning.
      picks.forEach((w,i)=>{w.priority=(cross?'3|00|~aged':'4 ')+String(i).padStart(10,'0');});
      return drain.apply(this,arguments);
    }finally{
      for(const [w,rank] of homePicks)w.priority=rank;
      for(const [a,rank] of pins)a.priority=rank;
      homePicks=null;inside=false;homeCross=false;
    }
  }
  function agedGrant(lane,state,w){
    const home=inside&&arguments.length===3;
    const promoted=lane==='render'&&serverPick?.w===w?serverPick:null;
    if(lane==='render'&&(!home||promoted))restore();
    const result=claim.apply(this,arguments);
    if(lane!=='render'||w.resourceKey!=='frameshift'||w.homeKind==='motion-validation')return result;
    if(home){
      if(homePicks.has(w)){account('home',w);metrics.homeTurns=1;if(homeCross)metrics.crossHome++;}
      else metrics.homeTurns=0;
    }else{
      const k=promoted?.k||classify(w,false,now(),true);
      if(k)metrics.finishStreak=finishing(k)?Math.min(2,metrics.finishStreak+1):0;
      if(promoted){
        account(promoted.k,w);metrics.serverTurns=1;if(promoted.cross)metrics.crossServer++;
      }else metrics.serverTurns=0;
    }
    return result;
  }
  const report=()=>({...metrics});
  function summary(){return {...stats.apply(this,arguments),aging:report()};}
  const api={version:7,threeDOff,stats:report,uninstall(){
    if(priority.getChoose()!==agedChoose||priority.getClaim()!==agedGrant||queue.drain!==agedDrain||queue.stats!==summary)return false;
    restore();priority.setChoose(choose);priority.setClaim(claim);
    queue.drain=drain;queue.stats=stats;delete queue.motionAging;return true;
  }};
  try{
    priority.setChoose(agedChoose);priority.setClaim(agedGrant);
    queue.drain=agedDrain;queue.stats=summary;queue.motionAging=api;
  }catch(error){
    if(priority.getChoose()===agedChoose)priority.setChoose(choose);
    if(priority.getClaim()===agedGrant)priority.setClaim(claim);
    queue.drain=drain;queue.stats=stats;throw error;
  }
  return api;
}
module.exports={install,oldest};
