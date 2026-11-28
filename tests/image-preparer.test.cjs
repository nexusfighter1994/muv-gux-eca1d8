'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {createImagePreparer,MAX_ACTIVE,PER_REQUEST}=require(path.join(__dirname,'../node/image-preparer.cjs'));

function slowFetcher(stats,ms=20){
  return async candidate=>{stats.active++;stats.max=Math.max(stats.max,stats.active);
    await new Promise(r=>setTimeout(r,ms));stats.active--;return {id:candidate.id};};
}
const candidates=n=>Array.from({length:n},(_,i)=>({id:String(i)}));

test('one request fetches up to 8 images at once and keeps order',async()=>{
  const prepare=createImagePreparer(),stats={active:0,max:0};
  const out=await prepare({candidates:candidates(20),signal:new AbortController().signal,readLimit:()=>20,fetchImage:slowFetcher(stats)});
  assert.equal(stats.max,PER_REQUEST);
  assert.deepEqual(out.map(o=>o.id),candidates(20).map(c=>c.id));
});
test('all requests together stay under 2 x siglipConcurrency (max 48)',async()=>{
  const prepare=createImagePreparer(),stats={active:0,max:0},signal=new AbortController().signal;
  await Promise.all(Array.from({length:10},()=>prepare({candidates:candidates(16),signal,readLimit:()=>3,fetchImage:slowFetcher(stats)})));
  assert.equal(stats.max,6);
  const big={active:0,max:0};
  await Promise.all(Array.from({length:10},()=>prepare({candidates:candidates(16),signal,readLimit:()=>40,fetchImage:slowFetcher(big)})));
  assert.equal(big.max,MAX_ACTIVE);
});
test('a failed image aborts the request and frees its slots',async()=>{
  const prepare=createImagePreparer(),signal=new AbortController().signal;
  await assert.rejects(prepare({candidates:candidates(10),signal,readLimit:()=>20,
    fetchImage:async c=>{if(c.id==='3')throw Error('image type');await new Promise(r=>setTimeout(r,5));return c;}}),/image type/);
  const stats={active:0,max:0};
  await prepare({candidates:candidates(8),signal,readLimit:()=>20,fetchImage:slowFetcher(stats)});
  assert.equal(stats.max,PER_REQUEST);
});
test('an aborted request rejects with the abort reason',async()=>{
  const prepare=createImagePreparer(),controller=new AbortController();
  const run=prepare({candidates:candidates(30),signal:controller.signal,readLimit:()=>1,fetchImage:slowFetcher({active:0,max:0},50)});
  controller.abort(Error('cancelled'));
  await assert.rejects(run,/cancelled/);
});

test('local candidates bypass a completely saturated WAN semaphore and stay bounded by MAX_LOCAL_ACTIVE', async () => {
  const { MAX_LOCAL_ACTIVE } = require(path.join(__dirname, '../node/image-preparer.cjs'));
  const prepare = createImagePreparer();
  const wanAbort = new AbortController();
  let wanStarted = 0;
  let releaseWan;
  const wanBlocker = new Promise(r => { releaseWan = r; });
  // Saturate WAN semaphore (readLimit=2 -> cap=4) with 4 hung external fetches
  const wanRun = prepare({
    candidates: candidates(4),
    signal: wanAbort.signal,
    readLimit: () => 2,
    isLocal: () => false,
    fetchImage: async c => { wanStarted++; await wanBlocker; return c; },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(wanStarted, 4, 'all 4 WAN slots saturated');

  // Now run 6 concurrent batches of 8 local candidates (48 total) while WAN is 100% blocked!
  const localStats = { active: 0, max: 0 };
  const localSignal = new AbortController().signal;
  const localResults = await Promise.all(
    Array.from({ length: 6 }, () => prepare({
      candidates: candidates(10),
      signal: localSignal,
      readLimit: () => 2,
      isLocal: () => true,
      fetchImage: slowFetcher(localStats, 15),
    }))
  );
  assert.equal(localResults.length, 6);
  assert.ok(localStats.max > 4, 'local reads bypassed the 4-slot WAN semaphore');
  assert.ok(localStats.max <= MAX_LOCAL_ACTIVE, `local concurrency ${localStats.max} <= ${MAX_LOCAL_ACTIVE}`);
  assert.equal(prepare.stats().localBypassed, 60);
  releaseWan();
  await wanRun;
});
