'use strict';
// Run with: node --expose-gc --test tests/abort-any-relay.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const events = require('node:events');
const http = require('node:http');
const R = require(process.env.VF_ANY_RELAY_MODULE || path.join(__dirname, '..', 'node', 'abort-any-relay.cjs'));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hasGc = typeof global.gc === 'function';
async function collect(rounds = 3) { for (let i = 0; i < rounds; i++) { global.gc(); await sleep(15); } }
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
async function withRelay(options, fn) { const api = R.install(options); try { return await fn(api); } finally { api.uninstall(); } }
const listeners = signal => events.getEventListeners(signal, 'abort').length;

test('installs once, finds the internal fields, uninstall puts Node\'s function back', () => {
  const before = AbortSignal.any;
  const api = R.install({});
  assert.notStrictEqual(AbortSignal.any, before);
  assert.strictEqual(R.install({ hotAfter: 1 }), api, 'a second install returns the first');
  assert.strictEqual(api.native, before);
  assert.deepStrictEqual(Object.keys(api.symbols).sort(), ['composite', 'dependants', 'sources', 'timeout']);
  assert.strictEqual(AbortSignal.any.name, 'any'); assert.strictEqual(AbortSignal.any.length, before.length);
  api.uninstall();
  assert.strictEqual(AbortSignal.any, before);
});

test('a source used rarely goes to Node unchanged', () => withRelay({ hotAfter: 5, rotate: 2 }, api => {
  const job = new AbortController(); const made = [];
  for (let i = 0; i < 5; i++) made.push(AbortSignal.any([job.signal]));
  assert.deepStrictEqual([api.stats.relayed, api.stats.native, api.stats.hubs], [0, 5, 0]);
  assert.strictEqual(listeners(job.signal), 0);
  job.abort('stop');
  for (const signal of made) { assert.strictEqual(signal.aborted, true); assert.strictEqual(signal.reason, 'stop'); }
}));

test('a source used often gets relays: one listener on it, every composite aborts once with its reason', () => withRelay({ hotAfter: 3, rotate: 4 }, api => {
  const job = new AbortController(); const made = []; const fired = [];
  for (let i = 0; i < 200; i++) { const signal = AbortSignal.any([job.signal]); signal.addEventListener('abort', () => fired.push(i)); made.push(signal); }
  assert.strictEqual(api.stats.relayed, 197);
  assert.strictEqual(listeners(job.signal), 1);
  const info = api.inspect(job.signal);
  assert.strictEqual(info.nativeDependants, 3, 'only the first three are tied to the source itself');
  assert.strictEqual(info.relays, Math.ceil(197 / 4));
  const reason = new Error('cancelled');
  job.abort(reason);
  for (const signal of made) { assert.strictEqual(signal.aborted, true); assert.strictEqual(signal.reason, reason); }
  assert.strictEqual(fired.length, 200); assert.strictEqual(new Set(fired).size, 200);
  assert.deepStrictEqual([api.stats.hubAborts, api.stats.relayAborts, api.stats.errors], [1, 50, 0]);
  const late = AbortSignal.any([job.signal]);
  assert.strictEqual(late.aborted, true); assert.strictEqual(late.reason, reason);
}));

test('an abort without a reason gives every composite the same AbortError object', () => withRelay({ hotAfter: 1, rotate: 2 }, () => {
  const job = new AbortController(); const made = [];
  for (let i = 0; i < 9; i++) made.push(AbortSignal.any([job.signal]));
  job.abort();
  assert.strictEqual(job.signal.reason.name, 'AbortError');
  for (const signal of made) assert.strictEqual(signal.reason, job.signal.reason);
}));

test('composites of composites follow the source through relays, also after the relay has changed', () => withRelay({ hotAfter: 1, rotate: 2 }, api => {
  const job = new AbortController(); const other = new AbortController();
  const isRelay = signal => api.inspect(signal).isRelay;
  const rootsOf = signal => Array.from(signal[api.symbols.sources]).map(ref => ref.deref());
  const scope = AbortSignal.any([job.signal]);              // first use: Node's own way
  const task = AbortSignal.any([scope, other.signal]);      // the job signal is now used often: relay
  assert.strictEqual(rootsOf(task).filter(isRelay).length, 1);
  const firstRelay = rootsOf(task).find(isRelay);
  const filler = []; for (let i = 0; i < 7; i++) filler.push(AbortSignal.any([scope]));   // moves on to newer relays
  const leaf = AbortSignal.any([task]);
  const leafRelays = rootsOf(leaf).filter(isRelay);
  assert.strictEqual(leafRelays.length, 2, 'both sources of the leaf are relays by now');
  assert.ok(!leafRelays.includes(firstRelay), 'the leaf hangs on a newer relay than its parent');
  other.abort('other first');
  assert.deepStrictEqual([task.aborted, leaf.aborted, scope.aborted], [true, true, false]);
  assert.strictEqual(leaf.reason, 'other first');
  job.abort('job later');
  assert.strictEqual(scope.reason, 'job later'); assert.strictEqual(leaf.reason, 'other first');
  for (const signal of filler) assert.strictEqual(signal.reason, 'job later');
  assert.strictEqual(api.stats.errors, 0);
}));

// Two worlds get the same random sequence of operations: one with Node's function, one with the relays.
function world(anyFn) {
  const w = { signals: [], controllers: [], fired: [], counts: [] };
  w.root = () => { const c = new AbortController(); w.controllers.push({ c, at: w.signals.length }); w.signals.push(c.signal); };
  w.composite = picks => { let made; try { made = anyFn(picks.map(i => w.signals[i])); } catch (error) { made = null; } w.signals.push(made); };
  w.listen = index => { const signal = w.signals[index]; if (signal) signal.addEventListener('abort', () => { w.fired.push(index); }); };
  w.abort = (k, reason) => { w.controllers[k].c.abort(reason); };
  w.snapshot = () => w.signals.map(signal => signal ? [signal.aborted, signal.reason] : null);
  return w;
}

test('same result as Node for random graphs of signals: aborted state, reason and fired listeners', () => withRelay({ hotAfter: 1, rotate: 2 }, api => {
  let compared = 0; let relayedTotal = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const next = rng(seed); const pick = n => Math.floor(next() * n);
    const a = world(signals => api.native.call(AbortSignal, signals)); const b = world(signals => AbortSignal.any(signals));
    const before = api.stats.relayed;
    a.root(); b.root();
    for (let step = 0; step < 70; step++) {
      const roll = next(); const size = a.signals.length;
      // Few aborts: a call with an already aborted source goes to Node anyway, and the relays are what is tested here.
      if (roll < 0.14) { a.root(); b.root(); }
      else if (roll < 0.78) { const picks = []; const n = 1 + pick(4); for (let i = 0; i < n; i++) picks.push(pick(size)); const usable = picks.filter(i => a.signals[i]); a.composite(usable); b.composite(usable); }
      else if (roll < 0.96) { const index = pick(size); a.listen(index); b.listen(index); }
      else { const k = pick(a.controllers.length); const reason = { why: 'seed ' + seed + ' step ' + step }; a.abort(k, reason); b.abort(k, reason); }
      const sa = a.snapshot(); const sb = b.snapshot();
      for (let i = 0; i < sa.length; i++) {
        if (sa[i] === null || sb[i] === null) { assert.strictEqual(sa[i], sb[i], `seed ${seed} step ${step}: signal ${i} exists in one world only`); continue; }
        if (sa[i][0] !== sb[i][0] || sa[i][1] !== sb[i][1]) assert.fail(`seed ${seed} step ${step}: signal ${i} is ${JSON.stringify(sb[i])} with relays, ${JSON.stringify(sa[i])} with Node`);
        compared += 1;
      }
    }
    assert.deepStrictEqual(b.fired.slice().sort((x, y) => x - y), a.fired.slice().sort((x, y) => x - y), `seed ${seed}: fired listeners differ`);
    relayedTotal += api.stats.relayed - before;
  }
  assert.ok(compared > 300000, 'states compared: ' + compared);
  assert.ok(relayedTotal > 4000, 'calls that went through relays: ' + relayedTotal);
  assert.strictEqual(api.stats.errors, 0, String(api.stats.lastError));
}));

test('with garbage collection in between, every kept composite still aborts exactly when one of its sources does', { skip: !hasGc }, () => withRelay({ hotAfter: 1, rotate: 2 }, async api => {
  let checked = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const next = rng(1000 + seed); const pick = n => Math.floor(next() * n);
    const controllers = []; const kept = [];  // kept: { signal, roots:Set<number>, expect:null|reason, fired:number }
    const warm = [];
    const addRoot = () => { const c = new AbortController(); controllers.push({ c, aborted: false, reason: undefined }); const k = controllers.length - 1; warm.push(AbortSignal.any([c.signal])); kept.push({ signal: c.signal, roots: new Set([k]), fired: 0 }); };
    const stateOf = entry => { for (const k of entry.roots) if (controllers[k].aborted) return true; return false; };
    addRoot(); addRoot();
    for (let step = 0; step < 90; step++) {
      const roll = next();
      if (roll < 0.10) addRoot();
      else if (roll < 0.65) {
        const n = 1 + pick(3); const inputs = []; for (let i = 0; i < n; i++) inputs.push(kept[pick(kept.length)]);
        const alreadyAborted = inputs.find(entry => entry.signal.aborted);
        const signal = AbortSignal.any(inputs.map(entry => entry.signal));
        const roots = new Set(); for (const entry of inputs) for (const k of entry.roots) roots.add(k);
        // Only half of them get a listener: Node keeps a composite with a listener alive, and the others must be
        // free to be collected so that relays are let go during the run.
        const entry = { signal, roots, fired: 0, bornAborted: Boolean(alreadyAborted), listening: next() < 0.5 };
        if (entry.listening) signal.addEventListener('abort', () => { entry.fired += 1; });
        kept.push(entry);
      } else if (roll < 0.80) {
        // forget some composites (never a root) and collect: the ones built from them must keep working
        for (let i = kept.length - 1; i >= 0; i--) if (kept[i].roots.size >= 1 && !controllers.some(x => x.c.signal === kept[i].signal) && next() < 0.35) kept.splice(i, 1);
        await collect(2);
      } else {
        const k = pick(controllers.length);
        if (!controllers[k].aborted) { controllers[k].aborted = true; controllers[k].reason = { seed, step }; controllers[k].c.abort(controllers[k].reason); }
      }
      for (const entry of kept) {
        const expected = entry.bornAborted || stateOf(entry);
        if (entry.signal.aborted !== expected) assert.fail(`seed ${seed} step ${step}: a composite with sources ${[...entry.roots]} is aborted=${entry.signal.aborted}, expected ${expected}`);
        checked += 1;
      }
    }
    for (const entry of kept) if (entry.listening && !entry.bornAborted) assert.strictEqual(entry.fired, entry.signal.aborted ? 1 : 0, `seed ${seed}: listener fired ${entry.fired} times`);
    warm.length = 0;
  }
  assert.ok(checked > 50000, 'states checked: ' + checked);
  assert.strictEqual(api.stats.errors, 0, String(api.stats.lastError));
  assert.ok(api.stats.detached > 20, 'relays were let go along the way: ' + api.stats.detached);
}));

test('a composite nobody holds any more still tells its listener', { skip: !hasGc }, () => withRelay({ hotAfter: 1, rotate: 2 }, async () => {
  const job = new AbortController(); const keep = [AbortSignal.any([job.signal]), AbortSignal.any([job.signal])];
  let count = 0;
  (() => { for (let i = 0; i < 20; i++) AbortSignal.any([job.signal]).addEventListener('abort', () => { count += 1; }); })();
  await collect(4);
  job.abort('late');
  assert.strictEqual(count, 20); assert.strictEqual(keep[0].reason, 'late');
}));

test('nothing piles up on a long-lived source, and relays are let go', { skip: !hasGc }, async t => {
  const TOTAL = 40000; const BATCH = 1000;
  const run = async make => {
    await collect();
    const base = process.memoryUsage().heapUsed;
    for (let made = 0; made < TOTAL; made += BATCH) { for (let i = 0; i < BATCH; i++) make(); global.gc(); await sleep(0); }
    await collect(4);
    return (process.memoryUsage().heapUsed - base) / TOTAL;
  };
  const plainJob = new AbortController(); const nativeAny = AbortSignal.any;
  const nativeBytes = await run(() => nativeAny([plainJob.signal]));
  await withRelay({}, async api => {
    const job = new AbortController();
    for (let i = 0; i < 40; i++) AbortSignal.any([job.signal]);
    const relayBytes = await run(() => AbortSignal.any([job.signal]));
    t.diagnostic(`left behind per composite on a long-lived source: Node ${nativeBytes.toFixed(0)} B, with relays ${relayBytes.toFixed(1)} B`);
    assert.ok(relayBytes < 20, 'bytes left per composite with relays: ' + relayBytes.toFixed(1));
    const info = api.inspect(job.signal);
    assert.ok(info.relays <= 3, 'relays still attached: ' + info.relays);
    assert.ok(info.nativeDependants <= 40, 'tied to the source itself: ' + info.nativeDependants);
    assert.strictEqual(listeners(job.signal), 1);
    assert.ok(api.stats.detached >= api.stats.relays - 3, `relays made ${api.stats.relays}, let go ${api.stats.detached}`);
    assert.strictEqual(api.stats.errors, 0, String(api.stats.lastError));
  });
  if (nativeBytes < 60) t.diagnostic('Node no longer leaves much behind here: this module may have become unnecessary');
});

test('collecting short-lived composites no longer walks all queued ones', { skip: !hasGc }, async t => {
  const HELD = 3000; const CHURN = 8000; const BATCH = 500;
  const run = async anyFn => {
    const job = new AbortController(); const held = [];
    for (let i = 0; i < HELD; i++) held.push(anyFn([job.signal]));
    await collect(2);
    const started = process.hrtime.bigint();
    for (let made = 0; made < CHURN; made += BATCH) { for (let i = 0; i < BATCH; i++) anyFn([job.signal]); global.gc(); await sleep(0); }
    await collect(2);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    job.abort('done'); assert.ok(held.every(signal => signal.aborted && signal.reason === 'done'));
    return ms;
  };
  const nativeAny = AbortSignal.any;
  const nativeMs = await run(signals => nativeAny(signals));
  const relayMs = await withRelay({}, () => run(signals => AbortSignal.any(signals)));
  t.diagnostic(`${CHURN} short-lived composites next to ${HELD} waiting ones: Node ${nativeMs.toFixed(0)} ms, with relays ${relayMs.toFixed(0)} ms`);
  assert.ok(relayMs < nativeMs, `with relays ${relayMs.toFixed(0)} ms, Node ${nativeMs.toFixed(0)} ms`);
});

test('timeouts keep working, and a composite that carries a timeout goes to Node unchanged', () => withRelay({ hotAfter: 1, rotate: 2 }, async api => {
  const job = new AbortController(); const keep = [AbortSignal.any([job.signal]), AbortSignal.any([job.signal])];
  let reason = null;
  (() => { AbortSignal.any([job.signal, AbortSignal.timeout(60)]).addEventListener('abort', event => { reason = event.target.reason; }); })();
  if (hasGc) await collect(2);
  await sleep(400);
  assert.ok(reason && reason.name === 'TimeoutError', 'timeout reason: ' + (reason && reason.name));
  const carrier = AbortSignal.any([job.signal, AbortSignal.timeout(600000)]);
  const nativeBefore = api.stats.native;
  const child = AbortSignal.any([carrier]);
  assert.strictEqual(api.stats.native, nativeBefore + 1);
  job.abort('x');
  assert.deepStrictEqual([carrier.aborted, child.aborted, child.reason, keep[1].reason], [true, true, 'x', 'x']);
}));

test('arguments are treated like Node treats them', () => withRelay({ hotAfter: 1, rotate: 2 }, api => {
  const job = new AbortController(); const keep = [AbortSignal.any([job.signal]), AbortSignal.any([job.signal])];
  const codeOf = fn => { try { fn(); return 'no error'; } catch (error) { return error.code || error.name; } };
  for (const bad of [[1], ['x'], [null], [job.signal, {}], undefined, 5, [undefined]]) {
    assert.strictEqual(codeOf(() => AbortSignal.any(bad)), codeOf(() => api.native.call(AbortSignal, bad)), 'argument ' + String(bad));
  }
  assert.strictEqual(AbortSignal.any([]).aborted, false);
  const fromSet = AbortSignal.any(new Set([job.signal]));
  const twice = AbortSignal.any([job.signal, job.signal]);
  const gone = AbortSignal.abort('gone');
  const withAborted = AbortSignal.any([job.signal, gone]);
  assert.deepStrictEqual([withAborted.aborted, withAborted.reason], [true, 'gone']);
  const { any } = AbortSignal;   // called without the class as "this"
  const loose = any([job.signal]);
  job.abort('end');
  assert.deepStrictEqual([fromSet.reason, twice.reason, loose.reason, keep[0].reason], ['end', 'end', 'end', 'end']);
  assert.strictEqual(api.stats.errors, 0, String(api.stats.lastError));
}));

test('switching it off sends new calls to Node; composites made before still abort', () => withRelay({ hotAfter: 1, rotate: 2 }, api => {
  const job = new AbortController(); const before = [];
  for (let i = 0; i < 12; i++) before.push(AbortSignal.any([job.signal]));
  api.disable();
  const relayed = api.stats.relayed;
  const after = []; for (let i = 0; i < 12; i++) after.push(AbortSignal.any([job.signal, before[i]]));
  assert.strictEqual(api.stats.relayed, relayed);
  job.abort('off');
  for (const signal of before.concat(after)) assert.strictEqual(signal.reason, 'off');
}));

test('listeners added to the source before it was used often run first, the rest in one go', () => withRelay({ hotAfter: 1, rotate: 2 }, () => {
  const job = new AbortController(); const order = [];
  job.signal.addEventListener('abort', () => order.push('source:early'));
  const made = []; for (let i = 0; i < 5; i++) { const signal = AbortSignal.any([job.signal]); signal.addEventListener('abort', () => order.push('composite:' + i)); made.push(signal); }
  job.signal.addEventListener('abort', () => order.push('source:late'));
  job.abort();
  assert.strictEqual(order[0], 'source:early');
  assert.strictEqual(order.length, 7);
  assert.deepStrictEqual(order.filter(x => x.startsWith('composite')).sort(), ['composite:0', 'composite:1', 'composite:2', 'composite:3', 'composite:4']);
}));

test('fetch takes a composite made through relays and is cancelled by the long-lived source', async () => {
  const server = http.createServer(() => { /* never answers */ });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  try {
    await withRelay({ hotAfter: 1, rotate: 2 }, async api => {
      const job = new AbortController(); const keep = [AbortSignal.any([job.signal]), AbortSignal.any([job.signal])];
      const reason = new Error('user cancelled');
      const pending = [];
      for (let i = 0; i < 6; i++) pending.push(fetch(url, { signal: AbortSignal.any([job.signal, AbortSignal.timeout(20000)]) }).then(() => 'answered', error => error));
      await sleep(150);
      job.abort(reason);
      const results = await Promise.all(pending);
      for (const result of results) assert.strictEqual(result, reason);
      assert.ok(api.stats.relayed >= 6); assert.strictEqual(api.stats.errors, 0, String(api.stats.lastError)); assert.strictEqual(keep.length, 2);
    });
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
