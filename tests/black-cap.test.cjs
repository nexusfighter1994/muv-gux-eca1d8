'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {attach,createCapReader,CAPS}=require('../node/home-black-lead.cjs');
function setup(n,capacity,caps,ready=()=>true){
  const scopes=new Map(),order=[],waiters=Array.from({length:n},(_,i)=>({resourceKey:'ffmpeg',homeKind:'black-lead',jobId:1,priority:'4',seq:i}));
  const state={waiters};
  const q={async drain(){order.push('trims at '+scopes.size);}};
  attach(q,{scopes,capacity:()=>capacity,getState:()=>state,memoryGate:async()=>true,claim:w=>{waiters.splice(waiters.indexOf(w),1);order.push('check');}},()=>false,ready,caps);
  return {q,scopes,order,waiters};
}
test('six checks get the first free slots, eight in total after the trims',async()=>{
  const s=setup(20,48);await s.q.drain();assert.equal(s.order.indexOf('trims at 6'),6);assert.equal(s.scopes.size,CAPS.max);assert.equal(s.waiters.length,12);
  await s.q.drain();assert.equal(s.scopes.size,8);
});
test('old values by knob: two first, five in total',async()=>{
  const s=setup(20,48,()=>({first:2,max:5}));await s.q.drain();assert.equal(s.order.indexOf('trims at 2'),2);assert.equal(s.scopes.size,5);
});
test('never above the free Home slots and nothing while Home pauses',async()=>{
  const s=setup(20,3);await s.q.drain();assert.equal(s.scopes.size,3);
  const p=setup(20,48,undefined,()=>false);await p.q.drain();assert.equal(p.scopes.size,0);
});
test('knob file: read every 5 s, bad values fall back, first never above max',()=>{
  let text='{"first":4,"max":10}',t=0,reads=0;const r=createCapReader({read:()=>{reads++;return text;},now:()=>t});
  assert.deepEqual(r(),{max:10,first:4});text='{"first":9,"max":3}';t=4000;assert.equal(r().max,10);assert.equal(reads,1);t=6000;assert.deepEqual(r(),{max:3,first:3});
  text='{"first":0,"max":99}';t=12000;assert.deepEqual(r(),{max:CAPS.max,first:CAPS.first});text='x';t=18000;assert.deepEqual(r(),{...CAPS});
});
