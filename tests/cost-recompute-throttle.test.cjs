'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const T = require(process.env.VF_THROTTLE_MODULE || path.join(__dirname, '..', 'node', 'cost-recompute-throttle.cjs'));

// Virtual clock and timers: nothing really waits.
function world(cfg = {}) {
  let t = 1_000_000; let seq = 0; const timers = [];
  const calls = [];
  const original = id => { calls.push([id, t]); if (original.fail) throw new Error('db is busy'); return { job: id, n: calls.length }; };
  const deps = {
    now: () => t,
    setTimer: (fn, ms) => { const timer = { id: seq += 1, at: t + ms, fn, done: false }; timers.push(timer); return timer; },
    read: () => ({ ...T.DEFAULTS, ...cfg, ...deps.cfg }),
    cfg: {},
  };
  const advance = ms => {
    const end = t + ms;
    for (;;) {
      const next = timers.filter(timer => !timer.done && timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      t = next.at; next.done = true; next.fn();
    }
    t = end;
  };
  return { deps, original, calls, advance, timers, now: () => t };
}

test('first call runs at once, later calls in the window wait for one rebuild at its end', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  const first = c.summary('a');
  assert.deepStrictEqual(first, { job: 'a', n: 1 });
  w.advance(2000);
  assert.strictEqual(c.summary('a'), first, 'second call gets the summary already known');
  w.advance(3000);
  assert.strictEqual(c.summary('a'), first);
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(c.pending(), 1);
  w.advance(9999);
  assert.strictEqual(w.calls.length, 1, 'not before the window ends');
  w.advance(1);
  assert.strictEqual(w.calls.length, 2, 'one rebuild when the window ends');
  assert.strictEqual(w.calls[1][1] - w.calls[0][1], 15000);
  assert.strictEqual(c.pending(), 0);
  assert.deepStrictEqual({ ran: c.stats.ran, skipped: c.stats.skipped, trailing: c.stats.trailing }, { ran: 1, skipped: 2, trailing: 1 });
  w.advance(60000);
  assert.strictEqual(w.calls.length, 2, 'no rebuild without a new usage row');
});

test('a burst of 950 usage rows in ten minutes costs 41 rebuilds instead of 950', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  for (let i = 0; i < 950; i += 1) { c.summary('db3aa71f'); w.advance(Math.round(600000 / 950)); }
  w.advance(20000);
  assert.ok(w.calls.length >= 40 && w.calls.length <= 42, 'rebuilds: ' + w.calls.length);
  for (let i = 1; i < w.calls.length; i += 1) assert.ok(w.calls[i][1] - w.calls[i - 1][1] >= 15000, 'never two rebuilds within one window');
  assert.strictEqual(c.pending(), 0);
});

test('the summary stored last always includes the last usage row', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary('a'); w.advance(14000); c.summary('a');
  const lastUsageRowAt = w.now();
  w.advance(5000);
  assert.ok(w.calls[w.calls.length - 1][1] >= lastUsageRowAt);
});

test('after the window a call runs at once again and videos do not share a window', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary('a'); c.summary('b');
  assert.strictEqual(w.calls.length, 2);
  w.advance(15000);
  const again = c.summary('a');
  assert.strictEqual(again.n, 3);
  assert.strictEqual(c.stats.ran, 3);
  assert.strictEqual(c.stats.jobs, 2);
});

test('the finishing step gets a fresh summary and settles a pending rebuild', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary('a'); w.advance(1000); c.summary('a');
  assert.strictEqual(c.pending(), 1);
  let seen = null;
  const finish = c.finishing(function (id, extra) { seen = c.summary(id); return [seen.n, extra, this && this.tag]; });
  assert.strictEqual(finish.__vfCostFinishing, true);
  assert.strictEqual(c.finishing(finish), finish, 'not wrapped twice');
  assert.deepStrictEqual(finish.call({ tag: 't' }, 'a', 'x'), [2, 'x', 't']);
  assert.strictEqual(w.calls.length, 2, 'ran inside the window because the finishing step asked');
  assert.strictEqual(c.stats.fresh, 1);
  w.advance(20000);
  assert.strictEqual(w.calls.length, 2, 'the pending rebuild had nothing left to do');
  w.advance(1); c.summary('a'); c.summary('a');
  assert.strictEqual(w.calls.length, 3, 'outside the finishing step the window applies again');
});

test('the finishing flag ends even when the step throws', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  const finish = c.finishing(() => { throw new Error('profile failed'); });
  assert.throws(() => finish('a'), /profile failed/);
  c.summary('a'); c.summary('a');
  assert.strictEqual(w.calls.length, 1, 'window applies after the failed finishing step');
});

test('switched off by the knob every call goes to the app function', () => {
  const w = world({ enabled: false }); const c = T.create(w.original, w.deps);
  c.summary('a'); c.summary('a'); c.summary('a');
  assert.strictEqual(w.calls.length, 3);
  assert.strictEqual(c.stats.direct, 3);
  w.deps.cfg = { enabled: true };
  c.summary('a'); c.summary('a');
  assert.strictEqual(w.calls.length, 4);
});

test('an error of the app function reaches the caller and is tried again at the next call', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  w.original.fail = true;
  assert.throws(() => c.summary('a'), /db is busy/);
  assert.throws(() => c.summary('a'), /db is busy/, 'no stale answer after a failure');
  w.original.fail = false;
  assert.strictEqual(c.summary('a').n, 3);
});

test('an error in the rebuild at the end of a window is counted, not thrown, and the next call rebuilds', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary('a'); w.advance(1000); c.summary('a');
  w.original.fail = true;
  w.advance(20000);
  assert.strictEqual(c.stats.errors, 1);
  w.original.fail = false;
  assert.strictEqual(c.summary('a').n, 3, 'runs at once: the failed rebuild left no summary');
});

test('a fault in the bookkeeping falls back to the app function', () => {
  const w = world(); w.deps.read = () => { throw new Error('knob unreadable'); };
  const c = T.create(w.original, w.deps);
  assert.deepStrictEqual(c.summary('a'), { job: 'a', n: 1 });
  assert.deepStrictEqual(c.summary('a'), { job: 'a', n: 2 });
  assert.strictEqual(c.stats.errors, 2);
});

test('videos idle for half an hour are forgotten, waiting ones are kept', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary('old'); w.advance(T.IDLE_MS + 1000);
  c.summary('new'); w.advance(1000); c.summary('new');
  c.prune();
  assert.strictEqual(c.size(), 1);
  assert.strictEqual(c.pending(), 1);
});

test('a missing job id is passed through', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  c.summary(null); c.summary(undefined);
  assert.strictEqual(w.calls.length, 2);
  assert.strictEqual(c.size(), 0);
});

test('knob file: defaults, limits and a short cache', () => {
  assert.deepStrictEqual(T.readConfig('x', () => { throw new Error('missing'); }), { enabled: true, windowSec: 15 });
  assert.deepStrictEqual(T.readConfig('x', () => '{"enabled": false, "windowSec": 0.2}'), { enabled: false, windowSec: 15 });
  assert.deepStrictEqual(T.readConfig('x', () => '{"windowSec": 5000}'), { enabled: true, windowSec: 300 });
  assert.deepStrictEqual(T.readConfig('x', () => '[1]'), { enabled: true, windowSec: 15 });
  let t = 0; let reads = 0;
  const cached = T.cachedConfig(() => t, () => { reads += 1; return { enabled: true, windowSec: 20 }; });
  cached(); cached(); t += T.CONFIG_TTL_MS - 1; cached();
  assert.strictEqual(reads, 1);
  t += 1; assert.strictEqual(cached().windowSec, 20);
  assert.strictEqual(reads, 2);
});

test('the wrapped function is marked and keeps the original', () => {
  const w = world(); const c = T.create(w.original, w.deps);
  assert.strictEqual(c.summary.__vfCostThrottle, true);
  assert.strictEqual(c.summary.__vfOriginal, w.original);
  assert.throws(() => T.create(null), /cost summary function expected/);
});
