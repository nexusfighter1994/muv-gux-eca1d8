'use strict';

// Rank only within segment rendering. Native interactive requests, finalization,
// reservations, resource caps and post-choice RAM checks retain their precedence.
function segment(w) { return typeof w?.priority==='string' && w.priority.startsWith('4|'); }
function kind(w) {
  if(!segment(w)||w.resourceKey!=='frameshift'||w.homeKind==='motion-validation'||w.taskClass==='animation-validation')return null;
  if(w.homeKind==='motion-native-recovery')return 'recovery';
  return w.opKey==='custom_animation'?'animation':null;
}
function compare(a,b) { return a.priority<b.priority?-1:a.priority>b.priority?1:a.seq-b.seq; }
function install({queue,scheduler,getState,getContext,priority}) {
  if(queue.motionPriority)return queue.motionPriority;
  const choose=priority.getChoose(),claim=priority.getClaim(),drain=queue.drain,stats=queue.stats,native=queue.native;
  if(![choose,claim,drain,stats,native,getState,getContext,priority.canAdmit,priority.setChoose,priority.setClaim,
    scheduler.whileAdmissionQueued].every(f=>typeof f==='function'))throw Error('Missing motion priority dependency');
  const counts={recovery:0,animation:0,homeAnimation:0,ordinaryTurns:0,homeOrdinaryTurns:0,
    serverStreak:0,homeStreak:0,preWaits:0,preWaiting:0,errors:0};
  let serverPick=null,homePick=null,inDrain=false,relocated=null;
  function restore(all){
    // The RAM check scans siblings in array order. Undo an unclaimed move
    // when a finishing/fair-share choice won instead in the same pump.
    if(relocated){
      const {item,first,next,previous}=relocated;relocated=null;
      const i=all.indexOf(item),j=all.indexOf(next);
      const back=j<0?all.indexOf(previous)+1:j;
      if(i>=0 && all[i+1]===first && back>i+1){all.splice(i,1);all.splice(back-1,0,item);}
    }
  }
  function chooseNext(lane,state,limit,skip) {
    if(lane!=='render')return choose.apply(this,arguments);
    const all=state.waiters;
    restore(all);
    serverPick=null;
    const base=choose.apply(this,arguments);
    if(!segment(base?.waiter)||counts.serverStreak>=2||kind(base.waiter)==='recovery')return base;
    const preferCustom=counts.serverStreak===1;
    let recovery=null,animation=null;
    for(const w of all){
      const k=kind(w);
      if(!k || (k==='animation' && (animation||(recovery&&!preferCustom)||kind(base.waiter))) ||
        (k==='recovery' && recovery && compare(recovery,w)<=0))continue;
      const reason=priority.canAdmit(lane,w.jobId,limit,w.resourceKey,w.priority);
      if(reason==='resource'||reason==='lane'||reason==='cooldown')return base;
      if(reason!==null)continue;
      if(k==='recovery')recovery=w;
      else {animation=w;if(preferCustom)break;}
    }
    const pick=preferCustom?(animation||recovery):(recovery||animation);
    if(!pick||pick===base.waiter)return base;
    const at=all.indexOf(pick),i=all.findIndex(w=>w.jobId===pick.jobId);
    if(i>=0&&i<at){
      relocated={item:pick,first:all[i],next:all[at+1],previous:all[at-1]};
      all.splice(at,1);all.splice(i,0,pick);
    }
    serverPick=pick;
    return {waiter:pick,reason:null};
  }
  function grant(lane,state,w) {
    const home=lane==='render' && inDrain && arguments.length===3;
    if(lane==='render'&&relocated)restore(state.waiters);
    const result=claim.apply(this,arguments);
    if(lane!=='render'||w.resourceKey!=='frameshift'||w.homeKind==='motion-validation'||w.taskClass==='animation-validation')return result;
    if(home){
      if(w===homePick){counts.homeAnimation++;counts.homeStreak++;}
      else {if(counts.homeStreak>=2)counts.homeOrdinaryTurns++;counts.homeStreak=0;}
    } else {
      if(w===serverPick){counts[kind(w)==='recovery'?'recovery':'animation']++;counts.serverStreak++;}
      else {if(counts.serverStreak>=2)counts.ordinaryTurns++;counts.serverStreak=0;}
      serverPick=null;
    }
    return result;
  }
  function drainHome(){
    if(inDrain||counts.homeStreak>=2)return invoke(null,this,arguments);
    let head=null,pick=null;
    for(const w of getState().waiters){
      if(w.homeKind!=='motion-home'||w.resourceKey!=='frameshift'||!segment(w))continue;
      if(!head||compare(w,head)<0)head=w;
      if(kind(w)==='animation'&&(!pick||compare(w,pick)<0))pick=w;
    }
    return invoke(kind(head)||!pick?null:pick,this,arguments);
  }
  function invoke(pick,self,args){
    if(inDrain)return drain.apply(self,args);
    // Home drain sorts synchronously by priority/seq. No job rank or sequence is changed.
    const saved=pick?.priority;
    inDrain=true;homePick=pick;
    try{
      if(pick)pick.priority='4!'+saved;
      return drain.apply(self,args);
    }finally{
      if(pick)pick.priority=saved;
      homePick=null;inDrain=false;
    }
  }
  function recover(){
    const ctx=getContext(),lease=ctx?.leases?.get('render'),s=lease?.boosted;
    const track=queue.valid(s)&&!s.recovering&&ctx.jobId===s.jobId&&ctx.leases.has('animationSegment');
    const result=native.apply(this,arguments);
    if(track && s.phase==='native-wait' && s.recovering){
      // Only the wait BEFORE scheduler.run lacks native accounting. The original
      // abort signal, recovery deadline and native execution remain untouched.
      counts.preWaits++;counts.preWaiting++;
      const waiting=new Promise(resolve=>{
        let timer;
        const done=()=>{if(timer){clearInterval(timer);timer=null;counts.preWaiting--;resolve();}};
        timer=setInterval(()=>{if(s.phase!=='native-wait'||!s.recovering||lease.released||!queue.valid(s))done();},50);
        timer.unref?.();
        result.then(done,done);
      });
      try{Promise.resolve(scheduler.whileAdmissionQueued(s.jobId,()=>waiting)).catch(()=>counts.errors++);}
      catch{counts.errors++;}
    }
    return result;
  }
  const report=()=>({...counts});
  function summary(){return {...stats.apply(this,arguments),priority:report()};}
  const api={version:1,stats:report,uninstall(){
    if(priority.getChoose()!==chooseNext||priority.getClaim()!==grant||queue.drain!==drainHome||
      queue.stats!==summary||queue.native!==recover)return false;
    restore(getState().waiters);
    priority.setChoose(choose);priority.setClaim(claim);
    queue.drain=drain;queue.stats=stats;queue.native=native;delete queue.motionPriority;
    return true;
  }};
  // Keep the existing SigLIP dispatch guard discoverable to its periodic installer.
  if(choose.__vfNativeCap)chooseNext.__vfNativeCap=true;
  try{
    priority.setChoose(chooseNext);priority.setClaim(grant);
    queue.drain=drainHome;queue.stats=summary;queue.native=recover;
    queue.motionPriority=api;
  }catch(e){
    if(priority.getChoose()===chooseNext)priority.setChoose(choose);
    if(priority.getClaim()===grant)priority.setClaim(claim);
    queue.drain=drain;queue.stats=stats;queue.native=native;
    throw e;
  }
  return api;
}
module.exports={install};
