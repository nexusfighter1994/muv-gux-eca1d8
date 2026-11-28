'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const headroom = require('../node/siglip-recovery-headroom.cjs');

function makeQueue({ gpuCap = 8, ocrCap = 4, candidateCap = 8 } = {}) {
  const scopes = new Map();
  const state = { activeTotal: 5, activeByResource: new Map([['siglip', 5]]), waiters: [] };
  let seq = 0, nonce = 0, gCap = gpuCap, oCap = ocrCap;
  const claimed = [];
  const addGpu = (n, priority = '4|13|a') => {
    for (let i = 0; i < n; i++) state.waiters.push({ jobId: 'g' + seq, seq: seq++, priority, resourceKey: 'siglip', homeKind: 'siglip-home' });
  };
  const addOcr = (n, priority = '4|13|a') => {
    for (let i = 0; i < n; i++) state.waiters.push({ jobId: 'o' + seq, seq: seq++, priority, resourceKey: 'siglip', homeKind: 'siglip-home-candidate', __vfOcrCandidate: true });
  };
  const baseQueue = {
    drain() {},
    release(s) { scopes.delete(s.nonce); state.activeTotal--; state.activeByResource.set('siglip', state.activeByResource.get('siglip') - 1); },
    serverView(fn) {
      const total = state.activeTotal, count = state.activeByResource.get('siglip') || 0;
      state.activeTotal = Math.max(0, total - scopes.size);
      state.activeByResource.set('siglip', Math.max(0, count - scopes.size));
      try { return fn(); } finally { state.activeTotal = total; state.activeByResource.set('siglip', count); }
    },
    stats() {
      return { capacity: gCap, active: scopes.size, queued: state.waiters.length, admitted: 0, completed: 0, failed: 0,
        recovering: [...scopes.values()].filter(s => s.recovering).length,
        submitted: [...scopes.values()].filter(s => s.pcSubmitted).length };
    },
  };
  const q = headroom.install(baseQueue, {
    scopes,
    getState: () => state,
    getCapacity: () => gCap,
    getOcrCapacity: () => oCap,
    newNonce: () => 'n' + (++nonce),
    claim(w, s) {
      state.waiters.splice(state.waiters.indexOf(w), 1);
      claimed.push(s);
      state.activeTotal++;
      state.activeByResource.set('siglip', (state.activeByResource.get('siglip') || 0) + 1);
    },
  });
  return { q, scopes, state, claimed, addGpu, addOcr, setGpuCap: v => { gCap = v; }, setOcrCap: v => { oCap = v; } };
}

test('Home CPU OCR never hijacks GPU SigLIP slots: 8/8 GPU + 4/4 OCR run simultaneously', () => {
  const f = makeQueue({ gpuCap: 8, ocrCap: 4 });
  // Put 20 higher-priority OCR waiters ahead of 30 GPU siglip-home waiters (worst-case hijack scenario)
  f.addOcr(20, '0|00|a');
  f.addGpu(30, '4|13|a');
  f.q.drain();
  const st = f.q.stats();
  assert.equal(st.homeActive, 8, 'all 8 GPU SigLIP slots filled');
  assert.equal(st.ocrActive, 4, 'OCR capped at its own 4 CPU slots (zero idle waiters)');
  assert.equal(st.ocrCapacity, 4);
  assert.equal(st.active, 12, 'total Home scopes = 8 GPU + 4 OCR');
  assert.equal(st.candidateActive, 0, 'OCR scopes do not count as GPU candidates');
  assert.equal(st.gpuQueued, 22);
  assert.equal(st.ocrQueued, 16);
  // serverView subtracts ALL 12 Home scopes so VPS native lane stays at 5
  f.q.serverView(() => {
    assert.equal(f.state.activeTotal, 5);
    assert.equal(f.state.activeByResource.get('siglip'), 5);
  });
});

test('GPU offline (cap=0) still allows Home CPU OCR (4/4); OCR offline (cap=0) still allows GPU (8/8)', () => {
  const f = makeQueue({ gpuCap: 0, ocrCap: 4 });
  f.addOcr(10); f.addGpu(10);
  f.q.drain();
  assert.equal(f.q.stats().homeActive, 0);
  assert.equal(f.q.stats().ocrActive, 4);

  const f2 = makeQueue({ gpuCap: 8, ocrCap: 0 });
  f2.addOcr(10); f2.addGpu(10);
  f2.q.drain();
  assert.equal(f2.q.stats().homeActive, 8);
  assert.equal(f2.q.stats().ocrActive, 0);
});

test('hot-upgrade marks existing candidate scopes as OCR, immediately unblocking GPU slots, and restores cleanly', () => {
  const scopes = new Map();
  // Simulate live hijack: 8 OCR candidate scopes currently holding all 8 GPU slots!
  for (let i = 0; i < 8; i++) scopes.set('old' + i, { nonce: 'old' + i, jobId: 'o' + i, kind: 'siglip-embed', candidate: true });
  const state = { waiters: Array.from({ length: 12 }, (_, i) => ({ jobId: 'g' + i, seq: i, priority: '4|13|a', resourceKey: 'siglip', homeKind: 'siglip-home' })) };
  const oldDrain = () => 'old';
  const oldStats = () => ({ active: scopes.size, admitted: 21389, completed: 20900, failed: 400, recovering: 0, submitted: 0 });
  const q = { __vfRecoveryHeadroom: { version: 3 }, drain: oldDrain, stats: oldStats };
  headroom.install(q, {
    scopes, getState: () => state, getCapacity: () => 8, getOcrCapacity: () => 4,
    markExistingCandidatesAsOcr: true,
    claim(w) { state.waiters.splice(state.waiters.indexOf(w), 1); },
  });
  q.drain();
  const st = q.stats();
  assert.equal(st.homeActive, 8, 'all 8 GPU slots immediately unblocked');
  assert.equal(st.ocrActive, 8, 'existing 8 OCR scopes tracked so 0 extra OCR admitted until drained below 4');
  assert.equal(st.admitted, 21389 + 8, 'admitted counter stays monotonic');
  q.__vfRecoveryHeadroom.restore();
  assert.equal(q.drain, oldDrain);
  assert.equal(q.stats, oldStats);
  assert.equal(q.__vfRecoveryHeadroom.version, 3);
});

test('defaultOcrCapacity reads __vfHomeOcr health.capacity and respects __vfHomeOcrGate limit', () => {
  const savedOcr = globalThis.__vfHomeOcr, savedGate = globalThis.__vfHomeOcrGate;
  try {
    delete globalThis.__vfHomeOcr; delete globalThis.__vfHomeOcrGate;
    assert.equal(headroom.defaultOcrCapacity(), 0);
    globalThis.__vfHomeOcr = { snapshot: () => ({ ready: true, capacity: 2, health: { capacity: 4 } }) };
    assert.equal(headroom.defaultOcrCapacity(), 4);
    globalThis.__vfHomeOcrGate = { stats: () => ({ inFlight: 4, waiting: 0, limit: 3 }) };
    assert.equal(headroom.defaultOcrCapacity(), 3);
    globalThis.__vfHomeOcr = { snapshot: () => ({ ready: false, capacity: 2, health: { capacity: 4 } }) };
    assert.equal(headroom.defaultOcrCapacity(), 0);
  } finally {
    if (savedOcr === undefined) delete globalThis.__vfHomeOcr; else globalThis.__vfHomeOcr = savedOcr;
    if (savedGate === undefined) delete globalThis.__vfHomeOcrGate; else globalThis.__vfHomeOcrGate = savedGate;
  }
});
