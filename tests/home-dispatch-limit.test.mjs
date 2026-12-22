import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let mod;
try { mod = require('../node/home-dispatch-limit.cjs'); } catch { mod = {}; }

test('independent dispatch limit allows forty while encoders remain eighteen plus fourteen', () => {
  assert.equal(typeof mod.dispatchCapacity, 'function');
  const health = {ready:true, capacity:32, checkedAt:1000};
  assert.equal(mod.dispatchCapacity(health, 40, 2000), 40);
  assert.equal(health.capacity, 32);
  assert.equal(mod.dispatchCapacity(health, 0, 2000), 32);
});
test('offline, zero capacity and stale health never admit work', () => {
  for (const health of [null, {ready:false,capacity:32,checkedAt:1000},
    {ready:true,capacity:0,checkedAt:1000}, {ready:true,capacity:32,checkedAt:0}]) {
    assert.equal(mod.dispatchCapacity(health,40,46000),0);
  }
});
test('invalid limits do not enlarge automatic capacity', () => {
  const health={ready:true,capacity:32,checkedAt:1000};
  for(const limit of [undefined,-1,121,1.5,'40',NaN])
    assert.equal(mod.dispatchCapacity(health,limit,2000),32);
  assert.equal(mod.dispatchCapacity(health,20,2000),20);
});
test('runtime setting is bounded, cached and defaults to automatic', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vf-dispatch-'));
  const file=path.join(dir,'limit.json');let now=1000;
  try {
    const read=mod.createLimitReader({file,now:()=>now});
    assert.equal(read(),0);
    fs.writeFileSync(file,JSON.stringify({slots:40}));now+=1100;
    assert.equal(read(),40);
    fs.writeFileSync(file,JSON.stringify({slots:999}));now+=1100;
    assert.equal(read(),0);
  } finally { fs.rmSync(dir,{recursive:true}); }
});
test('hot shim preserves accessor, timestamps and existing scopes, and installs once', () => {
  let health={ready:true,capacity:32,checkedAt:1000};
  const target={__vfHomeQueue:{scope:'unchanged'}};
  Object.defineProperty(target,'__vfHomeCapabilities',{configurable:true,
    get:()=>health,set:value=>{health=value;}});
  const result=mod.installHotDispatchLimit({target,readLimit:()=>40,now:()=>2000});
  assert.equal(target.__vfHomeCapabilities.capacity,40);
  assert.equal(target.__vfHomeCapabilities.checkedAt,1000);
  assert.equal(target.__vfHomeQueue.scope,'unchanged');
  assert.equal(mod.installHotDispatchLimit({target}),result);
  target.__vfHomeCapabilities={ready:false,capacity:0,checkedAt:2000};
  assert.equal(target.__vfHomeCapabilities.capacity,0);
  assert.equal(health.ready,false);
});
test('hot shim and cold admission use the same capacity function', () => {
  const source=fs.readFileSync(new URL('../node/home-queue.mjs',import.meta.url),'utf8');
  assert.match(source,/homeDispatch\.dispatchCapacity\(health,homeDispatch\.readLimit\(\)\)/);
});

test('scopes parked in server recovery add bounded dispatch slots', () => {
  const health={ready:true,capacity:32,checkedAt:Date.now()};
  const items=new Map([[1,{controller:new AbortController()}],[2,{controller:new AbortController()}]]);
  const aborted=new AbortController();aborted.abort();items.set(3,{controller:aborted});
  assert.equal(mod.recoveryPending(items),2);
  assert.equal(mod.dispatchCapacity(health,40,Date.now(),mod.recoveryPending(items)),42);
  const many=new Map(Array.from({length:40},(_,i)=>[i,{controller:new AbortController()}]));
  assert.equal(mod.recoveryPending(many),mod.MAX_RECOVERY_EXTRA);
  assert.equal(mod.recoveryPending(undefined),0);
  assert.equal(mod.dispatchCapacity({...health,ready:false},40,Date.now(),5),0);
});

test('over 50 (2026-12-21): slots up to 120, bounded by Home slots x prefetch', () => {
  const health={ready:true,capacity:29,checkedAt:1000};
  assert.equal(mod.rawDispatchCapacity(health,72,2000,0,2),58,'prefetch 2: 29 x 2');
  assert.equal(mod.rawDispatchCapacity(health,72,2000,0,3),72,'prefetch 3 lets 72 through');
  assert.equal(mod.rawDispatchCapacity(health,100,2000,0,4),100);
  assert.equal(mod.rawDispatchCapacity(health,72,2000,0,9),58,'invalid prefetch -> 2');
  assert.equal(mod.MAX_DISPATCH,120);
});
test('limit file prefetch is read with the slots', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vf-dispatch-'));
  const file=path.join(dir,'limit.json');let now=1000;
  try {
    fs.writeFileSync(file,JSON.stringify({slots:72,prefetch:3}));
    const read=mod.createLimitReader({file,now:()=>now});
    assert.equal(read(),72);assert.equal(read.prefetch,3);
    fs.writeFileSync(file,JSON.stringify({slots:72,prefetch:7}));now+=1100;
    assert.equal(read(),72);assert.equal(read.prefetch,null);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
