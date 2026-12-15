const test=require('node:test');
const assert=require('node:assert/strict');
const here=require('node:fs').existsSync(__dirname+'/home-black-lead.cjs')?'./':'../node/';
const {decodeResult,install,attach}=require(here+'home-black-lead.cjs');
const fit=require(here+'slow-fit.cjs');
const clip={size:12,sha256:'a'.repeat(64),unchanged:async()=>true};
const good={state:'done',version:1,frames:25,sha256:clip.sha256,runs:[['0','0.4'],['1.2','1.6']]};
const input='clip.source-0.mp4',output='clip.ready-0.mp4';
test('slow only exact peers, no overrides or unbounded values',()=>{
  assert.deepEqual(fit.recipe(input,output,1.21,6),{factor:'1.2100',duration:'6.000'});
  for(const a of [[input,output+'x',1.21,6],[input,output,1.21,6,{runFfmpeg:()=>{}}],
    [input,output,1.21,61],[input,output,NaN,6],[input,output,'1.2',6]])assert.equal(fit.recipe(...a),undefined);
  const v={codec_name:'h264',codec_type:'video',width:1280,height:720,r_frame_rate:'25/1',duration:'6',nb_frames:'150',pix_fmt:'yuv420p'};
  assert.ok(fit.verified([v],[v],6));
  for(const o of [[v,v],[{...v,width:850}],[{...v,duration:'5.3'}],[{...v,nb_frames:'1'}],[{...v,r_frame_rate:'24/1'}]])
    assert.ok(!fit.verified([v],o,6));
});
for(const mode of ['home','vultr','bad','override','legacy','disabled']){
  test('queued slow and black routing: '+mode,async()=>{
    let recover=0,released=0,local=0,tag;
    const q={stats:()=>({admitted:0}),drain:async()=>{},validScope:()=>true,runRecovery:async(s,fn)=>{recover++;return fn()}};
    const ctx={leases:new Map()};
    const scheduler={async run(job,lane,fn,o){tag=o?.homeKind;ctx.leases.set(lane,{boosted:tag?{kind:tag,jobId:job}:false});return fn()}};
    const first=scheduler.run;
    const b=install({original:()=>{},queue:q,parts:{},isAborted:()=>false,getContext:()=>ctx,on:()=>mode!=='disabled',
      detect:async()=>({runs:[1,2]}),slowNative:()=>{local++;return 'server'},scheduler,
      load:async()=>clip,slowRender:async()=>mode==='bad'?'invalid':'done',
      takePod:()=>['vultr','legacy'].includes(mode)?{check:async()=>good,slow:async()=>{},release(){released++}}:null}).blackLead;
    if(mode==='legacy'){
      ctx.leases.set('ffmpeg',{boosted:{kind:'black-legacy',jobId:'job'}});
      assert.equal((await b.legacy(input)).runs.length,2);
      assert.equal(released,1);assert.equal(b.stats.vultr,1);assert.equal(recover,0);return;
    }
    const DRs=b.slow,_r=input,bt=output,At={window:{slowFactor:1.2}},V=6,u=mode==='override'?{ffmpegAvailable:()=>false}:{};
    const result=await scheduler.run('job','ffmpeg',()=>DRs(_r,bt,At.window.slowFactor,V,u));
    assert.equal(tag,mode==='disabled'?undefined:'slow-fit');
    assert.equal(result,['bad','override','disabled'].includes(mode)?'server':output);
    assert.equal(recover,['bad','override'].includes(mode)?1:0);
    assert.equal(released,mode==='vultr'?1:0);
    assert.equal(local,result==='server'?1:0);b.stop();assert.equal(scheduler.run,first);
  });
}
test('reject incomplete, uncertain and mismatched responses',()=>{
  assert.match(decodeResult(good,clip),/black_end:1.6/);
  for(const delta of [{version:0},{frames:0},{sha256:''},{runs:null},{runs:[['0','NaN']]},{runs:[['1','0']]},{runs:[['0','1'],['0','2']]}])
    assert.throws(()=>decodeResult({...good,...delta},clip));
});
test('only tagged requests, capacity, memory and priority respected',async()=>{
  const scopes=new Map(),claimed=[],getState=()=>state;
  const w=(seq,k='black-lead')=>({resourceKey:'ffmpeg',homeKind:k,seq,jobId:seq,priority:'4'});
  const state={waiters:[w(1,null),w(4),w(2),w(3)]};
  let gate=false;
  const q={drain:async()=>{}};
  attach(q,{scopes,capacity:()=>1,getState,memoryGate:async()=>gate,claim(x){claimed.push(x.seq);state.waiters.splice(state.waiters.indexOf(x),1)}},id=>id===2,()=>true);
  await q.drain();assert.equal(scopes.size,0);
  gate=true;await Promise.all([q.drain(),q.drain()]);assert.deepEqual(claimed,[3]);
  assert.equal(scopes.size,1);
});
test('no grant after cancellation while waiting for memory',async()=>{
  const state={waiters:[{resourceKey:'ffmpeg',homeKind:'black-lead'}]},scopes=new Map();
  const q={drain:async()=>{}};
  attach(q,{scopes,capacity:()=>1,getState:()=>state,memoryGate:async()=>{state.waiters=[];return true},claim(){assert.fail()}},()=>false,()=>true);
  await q.drain();assert.equal(scopes.size,0);
});
for(const mode of ['home','vultr','native','bad','changed','offline','override','aborted','podDown']){
  test('single path '+mode,async()=>{
    let recover=0,local=0,released=0,trim=0;
    const q={stats:()=>({admitted:0}),drain:async()=>{},validScope:()=>true,runRecovery:async(s,fn)=>{recover++;return fn()}};
    const signal=mode==='aborted'?AbortSignal.abort():new AbortController().signal;
    const getContext=()=>inRun?{leases:new Map([['ffmpeg',{boosted:mode==='native'?false:{kind:'black-lead'},signal}]])}:null;
    let inRun=false;
    const scheduler={async run(job,key,fn,opt){inRun=true;try{return await fn()}finally{inRun=false}}};
    const Fyo=()=>{local++;return 'server'};
    const original=async({deps:a={},clipPath:e,scheduler:i})=>{
      const result=await i.run('job','ffmpeg',()=>(a.detectBlackLead||Fyo)(e));
      await i.run('job','ffmpeg',()=>trim++);
      return result;
    };
    const fn=install({original,queue:q,parts:{},isAborted:()=>false,getContext,on:()=>true,
      detect:async(_,opts)=>({runs:(await opts.runFfmpeg()).split('\n')}),
      load:async()=>({...clip,unchanged:async()=>mode!=='changed'}),
      takePod:()=>['vultr','podDown'].includes(mode)?{check:async()=>mode==='podDown'?null:good,release(){released++}}:null,
      sendHome:async()=>{if(mode==='offline')throw Error('offline');return mode==='bad'?{...good,frames:0}:good}});
    const run=()=>fn({scheduler,jobId:'job',clipPath:'x',deps:mode==='override'?{detectBlackLead:()=>123}:{}});
    if(mode==='aborted'){await assert.rejects(run);assert.equal(local,0);return;}
    const result=await run();
    assert.equal(trim,1);
    assert.equal(released,['vultr','podDown'].includes(mode)?1:0);
    assert.equal(recover,['bad','changed','offline'].includes(mode)?1:0);
    assert.equal(local,mode==='native'?1:recover);
    if(mode==='override')assert.equal(result,123);
    else if(!local)assert.equal(result.runs.length,2);
  });
}
