'use strict';
const assert = require('node:assert/strict');
const { install, installDepCleanOnly, findDependantSignalsSymbol } = require('./vf-job-work-turbo.cjs');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

test('o1-dedup-remove-and-abort-dispatch', () => {
  const c = new AbortController();
  const jobs = new Map([['j1', { controller: c, tasks: new Map() }]]);
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  const calls = [];
  const fn1 = () => calls.push('fn1');
  const fn2 = () => calls.push('fn2');
  const obj3 = { handleEvent() { calls.push('obj3'); } };

  c.signal.addEventListener('abort', fn1, { once: true });
  c.signal.addEventListener('abort', fn1, { once: true });
  c.signal.addEventListener('abort', fn2, { once: true });
  c.signal.addEventListener('abort', obj3, { once: true });
  c.signal.removeEventListener('abort', fn2);

  assert.equal(h.stats.addsFast, 3);
  assert.equal(h.stats.addsDeduped, 1);
  assert.equal(h.stats.removesFast, 1);
  assert.equal(h.stats.activeFastListeners, 2);

  c.abort('stop');
  assert.deepEqual(calls, ['fn1', 'obj3']);
  assert.equal(h.stats.abortsDispatched, 1);
  assert.equal(h.stats.activeFastListeners, 0);

  assert.equal(h.uninstall(), true);
  assert.equal(h.uninstall(), false);
});

test('pre-existing-listeners-still-fire-and-remove-cleanly', () => {
  const c = new AbortController();
  const fired = [];
  const preKeep = () => fired.push('preKeep');
  const preDrop = () => fired.push('preDrop');
  c.signal.addEventListener('abort', preKeep, { once: true });
  c.signal.addEventListener('abort', preDrop, { once: true });

  const jobs = new Map([['j1', { controller: c, tasks: new Map() }]]);
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  const postAdd = () => fired.push('postAdd');
  c.signal.addEventListener('abort', postAdd, { once: true });
  c.signal.removeEventListener('abort', preDrop);

  assert.equal(h.stats.removesFallback, 1);
  c.abort();
  assert.deepEqual(fired, ['preKeep', 'postAdd']);
  h.uninstall();
});

test('future-jobs-auto-wrapped-and-error-isolation', () => {
  const jobs = new Map();
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  const c2 = new AbortController();
  jobs.set('j2', { controller: c2, tasks: new Map() });
  assert.equal(h.stats.signalsWrapped, 1);

  const fired = [];
  c2.signal.addEventListener('abort', () => { throw new Error('boom'); }, { once: true });
  c2.signal.addEventListener('abort', () => fired.push('survived'), { once: true });
  c2.abort();

  assert.deepEqual(fired, ['survived']);
  assert.equal(h.stats.listenerErrors, 1);
  h.uninstall();
});

test('opts-signal-passthrough-works', () => {
  const c = new AbortController();
  const rm = new AbortController();
  const jobs = new Map([['j1', { controller: c, tasks: new Map() }]]);
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  let called = 0;
  c.signal.addEventListener('abort', () => { called++; }, { signal: rm.signal });
  assert.equal(h.stats.addsPassThrough, 1);
  rm.abort();
  c.abort();
  assert.equal(called, 0);
  h.uninstall();
});

test('uninstall-restores-native-and-preserves-active-listeners', () => {
  const c = new AbortController();
  const jobs = new Map([['j1', { controller: c, tasks: new Map() }]]);
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  const fired = [];
  c.signal.addEventListener('abort', () => fired.push('kept'), { once: true });
  assert.equal(h.uninstall(), true);
  assert.equal(Object.prototype.hasOwnProperty.call(c.signal, 'addEventListener'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(jobs, 'set'), false);

  c.abort();
  assert.deepEqual(fired, ['kept']);
});

test('dependant-signals-cleanup-coalescing-and-abort-cascade', () => {
  let clock = 10000;
  const c = new AbortController();
  const cOther = new AbortController();
  const composed1 = AbortSignal.any([c.signal, cOther.signal]);
  const composed2 = AbortSignal.any([c.signal, cOther.signal]);
  const jobs = new Map([['j1', { controller: c, tasks: new Map() }]]);

  const h = installDepCleanOnly({ jobWork: { jobs }, depCleanCoalesceMs: 250, now: () => clock, scanIntervalMs: 0, publishGlobal: false });
  const sym = findDependantSignalsSymbol(c.signal);
  assert.ok(sym, 'kDependantSignals symbol must exist in Node 22');
  assert.equal(h.stats.depSetsWrapped, 1);

  const depSet = c.signal[sym];
  let scanVisits = 0;
  // Simulate 200 FinalizationRegistry cleanup bursts within the same 1ms
  for (let i = 0; i < 200; i++) {
    depSet.forEach(() => { scanVisits++; });
  }
  assert.equal(h.stats.depCleanExecuted, 1);
  assert.equal(h.stats.depCleanCoalesced, 199);
  assert.equal(scanVisits, depSet.size); // scanned ONCE, not 200x!

  // After 250ms window passes, next cleanup executes normally
  clock += 300;
  depSet.forEach(() => { scanVisits++; });
  assert.equal(h.stats.depCleanExecuted, 2);

  // Immediately aborting (0ms after cleanup!) MUST STILL pass through and abort ALL composed signals!
  let c1Aborted = false, c2Aborted = false;
  composed1.addEventListener('abort', () => { c1Aborted = true; });
  composed2.addEventListener('abort', () => { c2Aborted = true; });
  c.abort('cancel-now');
  assert.equal(c1Aborted, true);
  assert.equal(c2Aborted, true);
  assert.equal(composed1.reason, 'cancel-now');
  assert.equal(h.stats.depAbortPassThrough, 1);

  assert.equal(h.uninstall(), true);
  assert.equal(Object.prototype.hasOwnProperty.call(depSet, 'forEach'), false);
  assert.equal(h.uninstall(), false);
});

test('scale-25000-listeners-under-200ms', () => {
  const c = new AbortController();
  const jobs = new Map([['huge', { controller: c, tasks: new Map() }]]);
  const h = install({ jobWork: { jobs }, publishGlobal: false });

  const t0 = Date.now();
  const fns = [];
  for (let i = 0; i < 25000; i++) {
    const fn = () => {};
    fns.push(fn);
    c.signal.addEventListener('abort', fn, { once: true });
  }
  const addMs = Date.now() - t0;
  assert.ok(addMs < 200, `expected <200ms for 25k adds, got ${addMs}ms`);
  assert.equal(h.stats.addsFast, 25000);

  const t1 = Date.now();
  for (let i = 0; i < 25000; i++) {
    c.signal.removeEventListener('abort', fns[i]);
  }
  const remMs = Date.now() - t1;
  assert.ok(remMs < 200, `expected <200ms for 25k removes, got ${remMs}ms`);
  assert.equal(h.stats.activeFastListeners, 0);
  console.log(`  [perf] 25k adds=${addMs}ms, 25k removes=${remMs}ms`);
  h.uninstall();
});

console.log(`ALL ${passed} TESTS PASSED`);
