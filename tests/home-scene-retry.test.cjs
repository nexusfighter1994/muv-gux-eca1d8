'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createSceneRetry, isFull, freeSlots, createHealthReader } = require('../node/home-scene-retry.cjs');
const tick = ms => new Promise(r => setTimeout(r, ms));
const FULL = { offloaded: false, reason: 'home_cpu_full' }, OK = { offloaded: true, verified: true, shots: [1] };
function setup({ answers, permitAfter = Infinity, health = () => ({ ready: true, at: Date.now(), cpuBusy: 2, cpuCapacity: 12, graphicsBusy: 0, graphicsCapacity: 14 }), knob } = {}) {
  const scope = { nonce: 'n' + Math.random(), kind: 'video-trim', jobId: 'j' }, calls = [];
  let released = 0, aborted = 0;
  const d = {
    getContext: () => ({ leases: new Map([['ffmpeg', { boosted: scope }]]) }), validScope: () => true,
    runCli: async r => { calls.push(['home', r.budgetMs]); const a = answers.length > 1 ? answers.shift() : answers[0]; if (a instanceof Error) throw a; return a; },
    runRecovery: async (s, fn, signal) => {
      const t0 = Date.now();
      while (Date.now() - t0 < permitAfter) { if (signal?.aborted) { aborted++; throw signal.reason; } await tick(3); }
      calls.push(['permit']); try { return await fn(); } finally { released++; }
    },
  };
  const r = createSceneRetry({ readHealth: health, readKnob: () => ({ tickMs: 5, ...knob }) }); r.wrap(d);
  // what wrapHomeScenes does after runCli
  const go = async (deadline = 400000, signal) => {
    const res = await d.runCli({ deadlineTs: Date.now() + deadline, budgetMs: 100 }, signal);
    return res.offloaded ? 'home' : d.runRecovery(scope, async () => { calls.push(['native']); return 'server'; }, signal);
  };
  return { d, r, scope, calls, go, info: () => ({ released, aborted }) };
}
test('free Home slot: the waiting scene goes back to Home, its server place is given up', async () => {
  const s = setup({ answers: [FULL, FULL, OK] });
  assert.equal(await s.go(), 'home'); await tick(20);
  assert.equal(s.r.state.homeWon, 1); assert.equal(s.r.state.refusedAgain, 1); assert.equal(s.info().aborted, 1);
  assert.ok(!s.calls.some(c => c[0] === 'native')); assert.equal(s.r.state.waiting, 0); assert.equal(s.scope.sceneWait, undefined);
});
test('full Home: the server permit wins, runs once and is released', async () => {
  const s = setup({ answers: [FULL], permitAfter: 40, health: () => ({ ready: true, at: Date.now(), cpuBusy: 12, cpuCapacity: 12, graphicsBusy: 0, graphicsCapacity: 14 }) });
  assert.equal(await s.go(), 'server'); await tick(10);
  assert.deepEqual(s.calls.map(c => c[0]), ['home', 'permit', 'native']); assert.equal(s.info().released, 1); assert.equal(s.r.held.size, 0);
  assert.equal(s.r.state.serverWon, 1); assert.equal(s.r.state.retries, 0);
});
test('waiting scope is marked so it does not brake the dispatch', async () => {
  const s = setup({ answers: [FULL], permitAfter: 60, health: () => null }); const p = s.go(); await tick(20);
  assert.equal(s.scope.sceneWait, true); assert.equal(s.r.state.waiting, 1); await p; assert.equal(s.scope.sceneWait, undefined);
});
test('too little time left for Home: only the server, as before', async () => {
  const s = setup({ answers: [FULL, OK], permitAfter: 40 }); assert.equal(await s.go(200000), 'server'); assert.equal(s.r.state.retries, 0); assert.equal(s.r.state.expired, 1);
});
test('a real Home failure is not retried again and again', async () => {
  const s = setup({ answers: [FULL, { offloaded: false, reason: 'verify' }], permitAfter: 60 }); assert.equal(await s.go(), 'server'); assert.equal(s.r.state.retries, 1);
});
test('other refusals (too large, disabled) go straight to the server', async () => {
  const s = setup({ answers: [{ offloaded: false, reason: 'download', errorType: 'SourceCap' }], permitAfter: 5 });
  assert.equal(await s.go(), 'server'); assert.equal(s.r.state.retries, 0); assert.equal(s.calls.length, 3);
});
test('cancelled job: leaves the wait and frees its server place', async () => {
  const c = new AbortController(), s = setup({ answers: [FULL], health: () => null }); const p = s.d.runCli({ deadlineTs: Date.now() + 4e5 }, c.signal);
  await tick(20); c.abort(new Error('stopped')); await p; await tick(20); assert.equal(s.info().aborted, 1); assert.equal(s.r.state.waiting, 0); assert.equal(s.r.held.size, 0);
});
test('switched off: exactly the old way', async () => {
  const s = setup({ answers: [FULL, OK], permitAfter: 10, knob: { enabled: false } }); assert.equal(await s.go(), 'server'); assert.equal(s.r.state.retries, 0);
  const t = setup({ answers: [FULL, OK], permitAfter: 10 }); assert.equal(t.r.unwrap(t.d), true); assert.equal(await t.go(), 'server'); assert.equal(t.r.unwrap(t.d), false);
});
test('one status lets in only as many scenes as it shows free slots, oldest first', async () => {
  const at = Date.now() + 1e6, h = { ready: true, at: Date.now(), cpuBusy: 10, cpuCapacity: 12, graphicsBusy: 0, graphicsCapacity: 14 };
  let running = 0, max = 0, started = 0;
  const r = createSceneRetry({ readHealth: () => h, readKnob: () => ({ tickMs: 5, maxParallel: 6 }) });
  const make = i => { let first = true; const scope = { nonce: 's' + i }; const d = { getContext: () => ({ leases: new Map([['ffmpeg', { boosted: scope }]]) }), validScope: () => true,
    runCli: async () => { if (first) { first = false; return FULL; } started++; running++; max = Math.max(max, running); await tick(15); running--; return OK; },
    runRecovery: (s, f, sig) => new Promise((_, rej) => sig.addEventListener('abort', () => rej(sig.reason))) }; r.wrap(d); return d.runCli({ deadlineTs: at }); };
  const all = [0, 1, 2, 3, 4].map(make); await tick(60); assert.equal(started, 2); assert.equal(max, 2);
  const timer = setInterval(() => { h.at = Date.now(); }, 10); await Promise.all(all); clearInterval(timer); assert.equal(started, 5);
});
test('helpers', async () => {
  assert.equal(isFull({ offloaded: false, reason: 'render', httpStatus: 503 }), true); assert.equal(isFull({ offloaded: false, reason: 'render', httpStatus: 500 }), false); assert.equal(isFull(null), false);
  const h = { ready: true, at: 100, cpuBusy: 5, cpuCapacity: 12, graphicsBusy: 13, graphicsCapacity: 14 };
  assert.equal(freeSlots(h, 100, 0), 1); assert.equal(freeSlots(h, 20000, 0), 0); assert.equal(freeSlots({ ...h, ready: false }, 100, 0), 0); assert.equal(freeSlots({ ready: true, at: 100 }, 100, 0), 0);
  let n = 0, wait = false; const read = createHealthReader({ isWaiting: () => wait, readFile: () => 't', everyMs: 0, fetchFn: async () => { n++; return { json: async () => ({ ready: true, cpuBusy: 1, cpuCapacity: 12, graphicsBusy: 0, graphicsCapacity: 14 }) }; } });
  read(); await tick(5); assert.equal(n, 0); wait = true; read(); await tick(5); assert.equal(read().cpuBusy, 1);
});
test('dispatch limit: waiting scenes do not brake Home, other waiting recoveries still do', () => {
  const { recoveryAdjustment } = require('../node/home-dispatch-limit.cjs');
  const items = (...l) => new Map(l.map((x, i) => [i, { started: !!x[0], scope: { sceneWait: x[1] || undefined }, controller: { signal: { aborted: !!x[2] } } }]));
  const many = (n, x) => Array.from({ length: n }, () => x);
  assert.equal(recoveryAdjustment(items(...many(8, [0, 1]))), 0); assert.equal(recoveryAdjustment(items(...many(20, [0, 1]))), 12); assert.equal(recoveryAdjustment(items(...many(60, [0, 1]))), 24);
  assert.equal(recoveryAdjustment(items(...many(5, [0, 0]))), -5); assert.equal(recoveryAdjustment(items(...many(5, [1, 0]))), 5);
  assert.equal(recoveryAdjustment(items(...many(5, [0, 1]), ...many(3, [0, 0]))), -3); assert.equal(recoveryAdjustment(items(...many(5, [0, 0, 1]))), 0); assert.equal(recoveryAdjustment(null), 0);
});
