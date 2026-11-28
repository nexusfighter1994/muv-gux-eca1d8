'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const headroom = require('../node/siglip-recovery-headroom.cjs');
const transportUrl = pathToFileURL(path.resolve(__dirname, '../node/home-siglip-transport.mjs')).href;
const homeUrl = pathToFileURL(path.resolve(__dirname, '../node/home-siglip.mjs')).href;

function makeQueue({ gpuCap = 16, ocrCap = 4, reservedBytes = 100 * 1024 * 1024, maxBytes = 512 * 1024 * 1024, withBuffers = true } = {}) {
  const scopes = new Map();
  const state = { activeTotal: 5, activeByResource: new Map([['siglip', 5]]), waiters: [] };
  let seq = 0, nonce = 0, gCap = gpuCap, oCap = ocrCap, bufReserved = reservedBytes, bufMax = maxBytes;
  const claimed = [];
  const addGpu = (n, priority = '4|13|a') => {
    for (let i = 0; i < n; i++) state.waiters.push({ jobId: 'g' + seq, seq: seq++, priority, resourceKey: 'siglip', homeKind: 'siglip-home' });
  };
  const addOcr = (n, priority = '4|13|a') => {
    for (let i = 0; i < n; i++) state.waiters.push({ jobId: 'o' + seq, seq: seq++, priority, resourceKey: 'siglip', homeKind: 'siglip-home-candidate', __vfOcrCandidate: true });
  };
  const baseQueue = {
    drain() {},
    release(s) {
      scopes.delete(s.nonce);
      state.activeTotal--;
      state.activeByResource.set('siglip', state.activeByResource.get('siglip') - 1);
    },
    serverView(fn) {
      const total = state.activeTotal, count = state.activeByResource.get('siglip') || 0;
      state.activeTotal = Math.max(0, total - scopes.size);
      state.activeByResource.set('siglip', Math.max(0, count - scopes.size));
      try { return fn(); } finally { state.activeTotal = total; state.activeByResource.set('siglip', count); }
    },
    stats() {
      return {
        capacity: gCap, active: scopes.size, queued: state.waiters.length, admitted: 0, completed: 0, failed: 0,
        recovering: [...scopes.values()].filter(s => s.recovering).length,
        submitted: [...scopes.values()].filter(s => s.pcSubmitted).length,
      };
    },
  };
  const q = headroom.install(baseQueue, {
    scopes,
    getState: () => state,
    getCapacity: () => gCap,
    getOcrCapacity: () => oCap,
    getBuffers: withBuffers ? () => ({ reservedBytes: bufReserved, maxBytes: bufMax }) : () => null,
    newNonce: () => 'n' + (++nonce),
    claim(w, s) {
      state.waiters.splice(state.waiters.indexOf(w), 1);
      claimed.push(s);
      state.activeTotal++;
      state.activeByResource.set('siglip', (state.activeByResource.get('siglip') || 0) + 1);
    },
  });
  return {
    q, scopes, state, claimed, addGpu, addOcr,
    setGpuCap: v => { gCap = v; },
    setOcrCap: v => { oCap = v; },
    setBufReserved: v => { bufReserved = v; },
  };
}

test('prefetch admits gpuCap + prefetch (16 + 8 = 24) below 72% buffer while keeping ocrCap independent', () => {
  const f = makeQueue({ gpuCap: 16, ocrCap: 4, reservedBytes: 150 * 1024 * 1024 });
  f.addGpu(50);
  f.addOcr(15, '0|00|a');
  f.q.drain();
  const st = f.q.stats();
  assert.equal(st.homeActive, 24, '16 GPU slots + 8 prefetch admitted');
  assert.equal(st.prefetchCap, 8);
  assert.equal(st.prefetchActive, 8);
  assert.equal(st.preparing, 24);
  assert.equal(st.submitted, 0);
  assert.equal(st.ocrActive, 4, 'OCR stays independent at 4/4');
  assert.equal(st.ocrCapacity, 4);
  assert.equal(st.active, 28, 'total scopes = 24 GPU + 4 OCR');
  assert.equal(st.gpuQueued, 26);
  assert.equal(st.ocrQueued, 11);

  // Mark 16 as submitted; 8 remain preparing; draining admits no more beyond 24
  for (let i = 0; i < 16; i++) f.claimed[i].pcSubmitted = true;
  f.q.drain();
  const st2 = f.q.stats();
  assert.equal(st2.homeActive, 24);
  assert.equal(st2.submitted, 16);
  assert.equal(st2.preparing, 8);
  assert.equal(st2.prefetchActive, 8);

  // serverView excludes all 28 Home scopes so native VPS SigLIP stays at 5
  f.q.serverView(() => {
    assert.equal(f.state.activeTotal, 5);
    assert.equal(f.state.activeByResource.get('siglip'), 5);
  });
});

test('prefetch auto-throttles to 0 at >=72% buffer budget and fails closed when buffer stats absent', () => {
  const maxBytes = 512 * 1024 * 1024;
  // Exactly at 72% threshold -> prefetch must be 0
  const f = makeQueue({ gpuCap: 16, ocrCap: 4, reservedBytes: Math.ceil(maxBytes * 0.72), maxBytes });
  f.addGpu(40);
  f.addOcr(10);
  f.q.drain();
  const st = f.q.stats();
  assert.equal(st.prefetchCap, 0);
  assert.equal(st.prefetchActive, 0);
  assert.equal(st.homeActive, 16, 'capped strictly at gpuCap=16 when buffer >= 72%');
  assert.equal(st.ocrActive, 4);

  // Once buffer drops below 72%, prefetch re-enables smoothly to +8 -> 24
  f.setBufReserved(Math.floor(maxBytes * 0.50));
  f.q.drain();
  const st2 = f.q.stats();
  assert.equal(st2.prefetchCap, 8);
  assert.equal(st2.homeActive, 24);
  assert.equal(st2.prefetchActive, 8);

  // Missing buffer monitor fails closed to prefetch=0
  const fNull = makeQueue({ gpuCap: 16, ocrCap: 4, withBuffers: false });
  fNull.addGpu(40);
  fNull.q.drain();
  assert.equal(fNull.q.stats().prefetchCap, 0);
  assert.equal(fNull.q.stats().homeActive, 16);
});

test('createSubmitGate caps concurrent POST /rank strictly at gpuCap (zero 503s) and handles AbortSignal cleanly', async () => {
  const { createSubmitGate, createHomeSiglipRankSender } = await import(transportUrl);
  const { createHomeSiglipBufferBudget } = await import(homeUrl);

  // 1) Standalone FIFO + AbortSignal gate test
  const gate = createSubmitGate({ readLimit: () => 2 });
  const order = [];
  const r1 = await gate.acquire(new AbortController().signal);
  const r2 = await gate.acquire(new AbortController().signal);
  assert.equal(gate.stats().active, 2);

  const acAbort = new AbortController();
  const p3 = gate.acquire(new AbortController().signal).then(rel => { order.push('p3'); return rel; });
  const pAborted = gate.acquire(acAbort.signal);
  const p4 = gate.acquire(new AbortController().signal).then(rel => { order.push('p4'); return rel; });
  assert.equal(gate.stats().waiting, 3);
  assert.equal(gate.stats().maxWaiting, 3);

  const cancelErr = Object.assign(Error('cancelled'), { name: 'AbortError' });
  acAbort.abort(cancelErr);
  await assert.rejects(pAborted, e => e === cancelErr);
  assert.equal(gate.stats().waiting, 2);

  // Pre-aborted signal rejects cleanly without consuming a slot
  const preAborted = new AbortController();
  preAborted.abort(cancelErr);
  await assert.rejects(gate.acquire(preAborted.signal), e => e === cancelErr);

  r1();
  const r3 = await p3;
  r2();
  const r4 = await p4;
  r3(); r4();
  assert.deepEqual(order, ['p3', 'p4'], 'strict FIFO order');
  assert.equal(gate.stats().active, 0);
  assert.equal(gate.stats().waiting, 0);
  assert.equal(gate.stats().acquired, 4);

  // 2) End-to-end 24 concurrent rankHome batches against strict 16-slot Home PC -> max 16 in flight, 0 503s!
  const budget = createHomeSiglipBufferBudget();
  const health = {
    ready: true, model_id: 'google/siglip2-base-patch16-384',
    model_revision: 'f775b65a79762255128c981547af89addcfe0f88',
    text_modes: ['siglip2'], multi_query: true, active_tasks: 0,
    configured_concurrency: 16, transferLimits: { siglipMaxImageMb: 100 },
  };
  let inFlightRank = 0, maxInFlightRank = 0, count503 = 0, completedRank = 0;
  const fetcher = async (url, options) => {
    if (url.endsWith('/health')) return Response.json(health);
    if (url.endsWith('/rank')) {
      inFlightRank++;
      if (inFlightRank > maxInFlightRank) maxInFlightRank = inFlightRank;
      if (inFlightRank > 16) {
        inFlightRank--;
        count503++;
        return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
      }
      await new Promise(r => setTimeout(r, 25));
      inFlightRank--;
      completedRank++;
      const parsed = JSON.parse(options.body);
      return Response.json({ status: 'completed', results: parsed.candidates.map(c => ({ id: c.id, score: 0.75 })) });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } });
  };
  const savedHealth = globalThis.__vfHomeSiglipHealth;
  globalThis.__vfHomeSiglipHealth = {
    getCapacity: () => 16,
    snapshot: () => ({ checkedAt: Date.now(), health }),
  };
  try {
    const rank = createHomeSiglipRankSender({
      getScope: () => ({}),
      budget,
      readConfig: () => ({ enabled: true, siglipEnabled: true, siglipConcurrency: 16 }),
      readToken: () => 'test-token-value-1234567890',
      readTransfer: () => ({ siglipMaxImageMb: 100 }),
      url: 'http://pc',
      fflow: null,
      fetcher,
    });
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) =>
      rank({ query: 'q' + i, candidates: [{ id: 'c' + i, image_url: 'https://img.example/' + i + '.png' }] })
    ));
    assert.equal(results.length, 24);
    assert.equal(completedRank, 24);
    assert.equal(maxInFlightRank, 16, 'never exceeded 16 simultaneous POST /rank calls');
    assert.equal(count503, 0, 'ZERO HTTP 503 responses');
    assert.equal(rank.submitGate.stats().active, 0);
    assert.equal(rank.submitGate.stats().acquired, 24);
    assert.ok(rank.submitGate.stats().maxWaiting >= 1, 'excess prepared batches queued cleanly in submitGate');
    assert.equal(typeof globalThis.__vfHomeSiglipSubmitGateStats, 'function');
    assert.equal(budget.stats().reservedBytes, 0);
  } finally {
    if (savedHealth === undefined) delete globalThis.__vfHomeSiglipHealth;
    else globalThis.__vfHomeSiglipHealth = savedHealth;
  }
});

test('live hot-upgrade from v4 to v5 preserves scopes, server stats, monotonic admitted, and restores cleanly to v4', () => {
  const scopes = new Map();
  for (let i = 0; i < 4; i++) scopes.set('ocr' + i, { nonce: 'ocr' + i, jobId: 'o' + i, kind: 'siglip-embed', candidate: true, ocr: true });
  for (let i = 0; i < 8; i++) scopes.set('gpu' + i, { nonce: 'gpu' + i, jobId: 'g' + i, kind: 'siglip-embed', candidate: false, ocr: false, pcSubmitted: true });
  const state = {
    waiters: Array.from({ length: 30 }, (_, i) => ({
      jobId: 'new' + i, seq: i, priority: '4|13|a', resourceKey: 'siglip', homeKind: 'siglip-home',
    })),
  };
  const v4Drain = () => 'v4-drain';
  const v4Stats = () => ({
    capacity: 16, active: scopes.size, admitted: 23377, completed: 22905, failed: 461,
    recovering: 0, submitted: 8, homeActive: 8, ocrActive: 4, ocrCapacity: 4,
    server: { active: 5, max: 5, homeConnected: true, configuredMax: 10, held: 137205 },
  });
  const q = { __vfRecoveryHeadroom: { version: 4 }, drain: v4Drain, stats: v4Stats };
  headroom.install(q, {
    scopes,
    getState: () => state,
    getCapacity: () => 16,
    getOcrCapacity: () => 4,
    getBuffers: () => ({ reservedBytes: 120 * 1024 * 1024, maxBytes: 512 * 1024 * 1024 }),
    claim(w) { state.waiters.splice(state.waiters.indexOf(w), 1); },
  });
  assert.equal(q.__vfRecoveryHeadroom.version, 5);

  // Idempotent install at v5
  const d5 = q.drain;
  headroom.install(q, { scopes, getState: () => state, getCapacity: () => 16, claim() {} });
  assert.equal(q.drain, d5);

  // Drain fills from 8 -> 24 (16 GPU + 8 prefetch)
  q.drain();
  const st = q.stats();
  assert.equal(st.homeActive, 24);
  assert.equal(st.submitted, 8);
  assert.equal(st.preparing, 16);
  assert.equal(st.prefetchCap, 8);
  assert.equal(st.prefetchActive, 8);
  assert.equal(st.ocrActive, 4);
  assert.equal(st.admitted, 23377 + 16, 'admitted counter stays strictly monotonic');
  assert.deepEqual(st.server, { active: 5, max: 5, homeConnected: true, configuredMax: 10, held: 137205 });

  // Cleanly restore v4
  q.__vfRecoveryHeadroom.restore();
  assert.equal(q.drain, v4Drain);
  assert.equal(q.stats, v4Stats);
  assert.equal(q.__vfRecoveryHeadroom.version, 4);
});
