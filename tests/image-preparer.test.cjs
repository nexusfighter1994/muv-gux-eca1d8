'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {createImagePreparer,MAX_ACTIVE,MAX_LOCAL_ACTIVE,PER_REQUEST}=require(path.join(__dirname,'../node/image-preparer.cjs'));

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

  // Now run 6 concurrent batches of 10 local candidates (60 total) while WAN is 100% blocked!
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

test('oldest-batch-first finishes Batch 1 before Batch 2 and 3 consume limited slots (no convoy stall)', async () => {
  const prepare = createImagePreparer();
  const signal = new AbortController().signal;
  const started = [];
  const batchDoneOrder = [];
  const makeBatch = (name) => prepare({
    candidates: candidates(8).map(c => ({ id: `${name}:${c.id}` })),
    signal,
    readLimit: () => 2, // global WAN cap = 4 slots across 3 batches x 8 candidates
    fetchImage: async (c) => {
      started.push(c.id);
      await new Promise(r => setTimeout(r, 15));
      return c;
    },
  }).then(out => { batchDoneOrder.push(name); return out; });

  const results = await Promise.all([makeBatch('B1'), makeBatch('B2'), makeBatch('B3')]);
  assert.equal(results.length, 3);
  assert.deepEqual(batchDoneOrder, ['B1', 'B2', 'B3'], 'batches complete strictly oldest-first');
  const b1LastStart = started.reduce((m, id, i) => id.startsWith('B1:') ? i : m, -1);
  const b2FirstStart = started.findIndex(id => id.startsWith('B2:'));
  const b2LastStart = started.reduce((m, id, i) => id.startsWith('B2:') ? i : m, -1);
  const b3FirstStart = started.findIndex(id => id.startsWith('B3:'));
  assert.ok(b1LastStart < b2FirstStart, `B1 last start (${b1LastStart}) < B2 first start (${b2FirstStart})`);
  assert.ok(b2LastStart < b3FirstStart, `B2 last start (${b2LastStart}) < B3 first start (${b3FirstStart})`);
  assert.equal(prepare.stats().mode, 'oldest-batch-first');
  assert.equal(prepare.stats().active, 0);
  assert.equal(prepare.stats().waiting, 0);
});

test('oldest-batch-first prevents local-disk convoy stalls across 6 contending batches', async () => {
  const prepare = createImagePreparer();
  const signal = new AbortController().signal;
  const doneOrder = [];
  const started = [];
  const makeLocalBatch = (idx) => prepare({
    candidates: candidates(16).map(c => ({ id: `L${idx}:${c.id}` })),
    signal,
    readLimit: () => 2,
    isLocal: () => true,
    fetchImage: async (c) => {
      started.push(c.id);
      await new Promise(r => setTimeout(r, 15));
      return c;
    },
  }).then(out => { doneOrder.push(idx); return out; });

  await Promise.all([1, 2, 3, 4, 5, 6].map(makeLocalBatch));
  const firstFour = new Set(doneOrder.slice(0, 4));
  assert.deepEqual([...firstFour].sort(), [1, 2, 3, 4], `first 4 batches finish first: ${doneOrder}`);
  assert.deepEqual(doneOrder.slice(4), [5, 6], `L5 and L6 finish after L1..L4: ${doneOrder}`);
  const l5First = started.findIndex(id => id.startsWith('L5:'));
  assert.ok(l5First >= 64, `L5 started at index ${l5First} (after 4x16=64 older local ops)`);
  assert.equal(prepare.stats().localActive, 0);
  assert.equal(prepare.stats().localWaiting, 0);
});

test('oldest-batch-first preserves abort and error semantics under contention without leaking slots', async () => {
  const prepare = createImagePreparer();
  const abortB2 = new AbortController();
  const okSig = new AbortController().signal;

  const b1 = prepare({
    candidates: candidates(8),
    signal: okSig,
    readLimit: () => 2,
    fetchImage: async (c) => {
      await new Promise(r => setTimeout(r, 10));
      if (c.id === '3') throw Error('boom-b1');
      return c;
    },
  });
  const b2 = prepare({
    candidates: candidates(8),
    signal: abortB2.signal,
    readLimit: () => 2,
    fetchImage: async (c) => { await new Promise(r => setTimeout(r, 10)); return c; },
  });
  const b3 = prepare({
    candidates: candidates(8),
    signal: okSig,
    readLimit: () => 2,
    fetchImage: async (c) => { await new Promise(r => setTimeout(r, 5)); return { ok: c.id }; },
  });

  const p1 = assert.rejects(b1, /boom-b1/);
  const p2 = assert.rejects(b2, /abort-b2/);
  abortB2.abort(Error('abort-b2'));
  const [, , out3] = await Promise.all([p1, p2, b3]);
  assert.equal(out3.length, 8);
  assert.deepEqual(out3.map(x => x.ok), candidates(8).map(c => c.id));
  const st = prepare.stats();
  assert.equal(st.active, 0);
  assert.equal(st.waiting, 0);
  assert.equal(st.localActive, 0);
  assert.equal(st.localWaiting, 0);
});
