'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
require('node:v8').setFlagsFromString('--expose-gc');
const gc = require('node:vm').runInNewContext('gc');
delete globalThis.__vfLaneRelease;
delete globalThis.__vfOpPriority;
const lr = require('../node/lane-release.cjs');
const op = require('../node/op-priority.cjs');

// The scheduler shape that leaked (umc): the lease's checkAbort shares the scheduler context with the callback,
// the lease sits in the lane store, and a promise created inside the task outlives it.
function makeScheduler() {
  const store = new AsyncLocalStorage();
  const keep = [];
  const run = async function (jobId, lane, r) {
    const u = () => jobId;
    const j = V => r(V);
    const k = { lane, checkAbort: u };
    return await store.run({ jobId, leases: new Map([[lane, k]]) }, () => j(1));
  };
  return { scheduler: { run }, keep };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function aliveAfter(runner, lane, n) {
  const { keep } = runner;
  const refs = [];
  for (let i = 0; i < n; i++) {
    const box = { img: 'data:image/jpeg;base64,' + 'A'.repeat(20000 + i) };
    refs.push(new WeakRef(box));
    await runner.scheduler.run('job', lane, () => { keep.push(new Promise(() => {})); return box.img.length; });
  }
  await tick(); gc(); await tick(); gc();
  return refs.filter(r => r.deref()).length;
}

test('without the forwarder the lane store keeps every task callback (the leak)', async () => {
  const runner = makeScheduler();
  assert.equal(await aliveAfter(runner, 'llm', 20), 20);
});

test('op-priority with lane-release: llm and vision callbacks are let go, other lanes unchanged', async () => {
  const runner = makeScheduler();
  runner.scheduler.run = op.wrapRun(runner.scheduler.run);
  assert.equal(await aliveAfter(runner, 'llm', 20), 0, 'llm released');
  assert.equal(await aliveAfter(runner, 'vision', 20), 0, 'vision released');
  assert.equal(await aliveAfter(runner, 'ffmpeg', 5), 5, 'ffmpeg callbacks are passed on unchanged');
  assert.equal(lr.state.stats.wrapped, 40);
  assert.equal(lr.state.stats.released, 40);
});

test('the forwarder behaves like the callback: args, this, result, length, name, source, markers', async () => {
  const seen = [];
  const run = function (jobId, lane, cb, options) { seen.push({ cb, options }); return Promise.resolve(cb.call({ me: 1 }, 'v')); };
  const wrapped = op.wrapRun(run);
  const cb = function named(x) { return [this.me, x]; };
  cb.__vfMarker = 'm'; cb.__vfObj = { big: 1 };
  assert.deepEqual(await wrapped('j', 'llm', cb, { o: 1 }), [1, 'v']);
  const passed = seen.at(-1).cb;
  assert.notEqual(passed, cb);
  assert.equal(passed.length, 1);
  assert.equal(passed.name, 'named');
  assert.equal(String(passed), String(cb));
  assert.equal(passed.__vfMarker, 'm', 'primitive markers copied');
  assert.equal(passed.__vfObj, undefined, 'object markers not copied (they would keep things alive)');
  assert.deepEqual(seen.at(-1).options, { o: 1 });
  await tick();
  assert.throws(() => passed('late'), /already released/);
});

test('released on rejection and on a synchronous throw; plain values release at once', async () => {
  const before = lr.state.stats.released;
  const rejecting = op.wrapRun(async () => { throw new Error('boom'); });
  await assert.rejects(rejecting('j', 'llm', () => 1), /boom/);
  await tick();
  const throwing = op.wrapRun(() => { throw new Error('sync'); });
  assert.throws(() => throwing('j', 'vision', () => 1), /sync/);
  const plain = op.wrapRun((jobId, lane) => lane);
  assert.equal(plain('j', 'llm', () => 1), 'llm');
  assert.equal(lr.state.stats.released, before + 3);
});

test('switched off: callbacks pass unchanged', async () => {
  lr.state.enabled = false;
  try {
    let got = null;
    const wrapped = op.wrapRun(function (jobId, lane, cb) { got = cb; return Promise.resolve(); });
    const cb = () => 1;
    await wrapped('j', 'llm', cb);
    assert.equal(got, cb);
  } finally { lr.state.enabled = true; }
});

test('a differently shaped global (the hot install) is not reused', () => {
  assert.equal(lr.state.version, lr.VERSION);
  assert.ok(Array.isArray(lr.state.sample));
  assert.match(lr.state.read(0), /"version":1/);
});
