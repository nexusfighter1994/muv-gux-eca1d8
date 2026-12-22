// siglip-recovery-headroom v6 (2026-12-21): one job's native recoveries cannot take every SigLIP scope.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const home=await import(process.env.VF_SIGLIP_TEST_MODULE?pathToFileURL(process.env.VF_SIGLIP_TEST_MODULE):new URL('../node/home-siglip.mjs',import.meta.url));
const {default:headroom}=await import('../node/siglip-recovery-headroom.cjs');

function fixture(capacity=20) {
  const scopes=new Map(),claimed=[];
  const state={activeTotal:10,activeByResource:new Map([['siglip',10]]),waiters:[]};
  let seq=0;
  const add=(count,jobId)=>{for(let i=0;i<count;i++)state.waiters.push({jobId,seq:seq++,priority:'a',resourceKey:'siglip',homeKind:'siglip-home'});};
  const q=home.createHomeSiglipQueue({scopes,getState:()=>state,getCapacity:()=>capacity,
    claim(w,s){state.waiters.splice(state.waiters.indexOf(w),1);claimed.push(s);state.activeTotal++;state.activeByResource.set('siglip',state.activeByResource.get('siglip')+1);}});
  return {q,scopes,state,claimed,add};
}
const recoveringOf=(f,job)=>[...f.scopes.values()].filter(s=>s.recovering&&s.jobId===job).length;

test('a flooding job stops growing once 12 of its scopes recover; other jobs keep getting Home places',()=>{
  const f=fixture();
  f.add(200,'flood');
  for(let round=0;round<6;round++){f.q.drain();for(const s of f.scopes.values())if(s.jobId==='flood')s.recovering=true;}
  // the first wave (20 Home places) is admitted before any of it fails; after that the job gets nothing new
  assert.equal(recoveringOf(f,'flood'),20,'no growth beyond the first wave (was 73 live)');
  assert.ok(f.state.waiters.filter(w=>w.jobId==='flood').length>150,'the rest of the flooding job waits');
  f.add(30,'other');f.q.drain();
  const other=[...f.scopes.values()].filter(s=>s.jobId==='other'&&!s.recovering).length;
  assert.equal(other,20,'another job fills the Home places at once');
  const st=f.q.stats();
  assert.equal(st.jobRecoveryCap,12);assert.ok(st.jobRecoverySkips>0);assert.equal(st.recoveringByJob.flood,20);
});

test('the job gets places again once fewer than 12 of its scopes recover',()=>{
  const f=fixture();f.add(50,'flood');
  for(let round=0;round<4;round++){f.q.drain();for(const s of f.scopes.values())s.recovering=true;}
  assert.equal(recoveringOf(f,'flood'),20);
  const end=n=>{for(const s of [...f.scopes.values()].filter(s=>s.recovering).slice(0,n)){f.q.release(s,true);f.scopes.delete(s.nonce);}};
  end(8);f.q.drain();
  assert.equal([...f.scopes.values()].filter(s=>!s.recovering).length,0,'12 still recovering: nothing new');
  end(1);f.q.drain();
  assert.ok([...f.scopes.values()].filter(s=>!s.recovering).length>=1,'11 recovering: new places again');
});

test('cap knob: file value 1-60 used, invalid falls back to 12, re-read after 10 s',()=>{
  let t=0,body='{"cap":3}';
  const cap=headroom.createJobRecoveryCap({file:'x',now:()=>t,read:()=>body});
  assert.equal(cap(),3);
  body='{"cap":999}';assert.equal(cap(),3,'cached');
  t=10000;assert.equal(cap(),12,'invalid -> 12');
  body='nope';t=20000;assert.equal(cap(),12);
});
