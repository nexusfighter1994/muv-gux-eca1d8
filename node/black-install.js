;(() => {
  const g=globalThis;
  if(typeof Jyo!=='function'||typeof Fyo!=='function'||typeof DRs!=='function')return 'skip:bindings';
  if(!g.__vfHomeQueue){
    let remaining=60;
    const timer=setInterval(()=>{if(g.__vfHomeQueue||!--remaining){
      clearInterval(timer);if(g.__vfHomeQueue)try{start();}catch{}
    }},500);timer.unref();return 'deferred';
  }
  return start();
  function start(){
  if(Jyo.blackLead?.stats.version===3)return 'unchanged:ok';
  const req=process.getBuiltinModule('module').createRequire('/app/server/dist/index.mjs');
  const hash=fn=>req('node:crypto').createHash('sha256').update(String(fn)).digest('hex').slice(0,16);
  const prev=Jyo.blackLead;
  if(hash(prev?.original||Jyo)!=='65042a7705eb5125'||hash(prev?.detect||Fyo)!=='d18779dbf7c9759a'||
     hash(DRs)!=='258ed1840b71b55e'||(prev&&prev.legacy!==Fyo)||
     hash(cRs)!=='7198089b232be9ba'||hash(lRs)!=='1532f84b76937352')return 'skip:signature';
  const queue=g.__vfHomeQueue;
  if(!queue.blackAdmission||!g.__vfHomeContext)return 'skip:queue';
  function takePod(jobId){
    const s=g.__vfStaticPod;
    if(!s?.accepting||s.canSendRender?.vfBlackWait||s.creditState()!=='active'||!Irt('brollAnalysis')||bd()||
       ur.waiters.length||s.renderGate?.pending>=s.renderGate?.limit||
       process.env.VIDFORGE_MOCK_PROVIDERS==='1'||process.env.VIDFORGE_MOCK_FFLOW==='1')return;
    const pods=f2e();
    if(pods.length!==1)return;
    const p=pods[0];
    if(!p.id?.startsWith('vultr')||!p.capabilities?.render||!SVt(p)||p.inflight+2>LM(p))return;
    v7(ip.FFLOW_OPERATION,{throwOnDeny:true});
    const l=WGn(jobId);
    if(!l)return;
    if(l.podId!==p.id || !URL.canParse(l.renderBaseUrl) || new URL(l.renderBaseUrl).hostname!==s.host){
      l.release();return;
    }
    const send=(clip,target,spec,abort)=>l.runOperation(async signal=>{
      const ctx={...l,signal:AbortSignal.any([signal,AbortSignal.timeout(spec?95000:45000),abort].filter(Boolean))};
      const health=await Oat(ctx,'/health',{timeoutMs:4000});
      if(health?.blackLead?.version!==1)return {state:'unsupported'};
      if(spec && health.blackLead.slowFit!==1)return {state:'unsupported'};
      if(health.status!=='healthy'||health.queued||health.running>=health.concurrency||
         health.blackLead.busy>=2)return {state:'busy'};
      l.assertActive();
      if(Oe.isJobAborted(jobId)||!s.accepting||s.creditState()!=='active')return {state:'stopped'};
      const sha256=await Yer(ctx,clip.file);
      if(sha256!==clip.sha256)return {state:'changed'};
      l.assertActive();
      if(!s.accepting||s.creditState()!=='active'||Oe.isJobAborted(jobId))return {state:'stopped'};
      if(spec)return req('./vf-custom/slow-fit.cjs').download(await Dat(ctx,'/v1/slow-fit',{
        method:'POST',json:{sha256,size:clip.size,...spec},timeoutMs:72000}),target);
      return Oat(ctx,'/v1/black-lead',{method:'POST',json:{sha256,size:clip.size},timeoutMs:34000});
    });
    return {release:()=>l.release(),check:clip=>send(clip),slow:send};
  }
  const file=req.resolve('./vf-custom/home-black-lead.cjs');
  if(prev)delete req.cache[file];
  const mod=req(file);
  if(prev){prev.stop();Jyo=prev.original;}
  Jyo=mod.install({original:Jyo,detect:prev?.detect||Fyo,queue,scheduler:Oe,slowNative:DRs,parts:queue.blackAdmission,getContext:g.__vfHomeContext,
    isAborted:id=>Oe.isJobAborted(id),takePod});
  g.__vfBlackLead=Jyo.blackLead;
  Fyo=Jyo.blackLead.legacy;
  DRs=Jyo.blackLead.slow;
  return 'set:black-lead-v3';
  }
})()
