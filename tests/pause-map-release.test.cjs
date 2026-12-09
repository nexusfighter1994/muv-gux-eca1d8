'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const P = require(process.env.VF_PAUSE_MODULE || path.join(__dirname, '..', 'node', 'pause-map-release.cjs'));

function setup({ answer = { ok: true, status: 'pausing' }, waiting = 2, releaseThrows = false } = {}) {
  const calls = []; const logs = [];
  const original = function (jobId, extra) { calls.push(['pause', jobId, extra, this && this.tag]); return typeof answer === 'function' ? answer(jobId) : answer; };
  const release = (jobId, error) => { calls.push(['release', jobId, error.name, error.noRetry, error.message]); if (releaseThrows) throw new Error('queue gone'); return waiting; };
  const wrapped = P.wrapPause(original, { release, log: line => logs.push(line) });
  return { wrapped, calls, logs, original };
}

test('a running video that goes to "pausing" gets its waiting maps handed back, after the pause itself', () => {
  const s = setup();
  const out = s.wrapped.call({ tag: 'ctx' }, 'db3aa71f-72ae', 'x');
  assert.deepStrictEqual(out, { ok: true, status: 'pausing' });
  assert.deepStrictEqual(s.calls, [['pause', 'db3aa71f-72ae', 'x', 'ctx'], ['release', 'db3aa71f-72ae', 'PipelinePausedError', true, 'Job paused']]);
  assert.deepStrictEqual({ pauses: s.wrapped.stats.pauses, pausing: s.wrapped.stats.pausing, released: s.wrapped.stats.released, lastJob: s.wrapped.stats.lastJob },
    { pauses: 1, pausing: 1, released: 2, lastJob: 'db3aa71f' });
  assert.match(s.logs[0], /db3aa71f: handed back 2 waiting 3D map render\(s\)/);
});

test('a waiting video that is paused at once, a refused pause and an unknown video are left alone', () => {
  for (const answer of [{ ok: true, status: 'paused' }, { ok: false, status: 409, error: 'Only queued or running jobs can be paused' }, { ok: false, status: 404 }, null]) {
    const s = setup({ answer });
    assert.strictEqual(s.wrapped('job-1'), answer);
    assert.deepStrictEqual(s.calls.map(c => c[0]), ['pause'], JSON.stringify(answer));
    assert.strictEqual(s.wrapped.stats.released, 0);
  }
});

test('no waiting map: nothing is logged', () => {
  const s = setup({ waiting: 0 });
  s.wrapped('job-1');
  assert.deepStrictEqual(s.logs, []);
  assert.strictEqual(s.wrapped.stats.pausing, 1);
});

test('an error while handing back never changes the answer of the pause', () => {
  const s = setup({ releaseThrows: true });
  assert.deepStrictEqual(s.wrapped('job-1'), { ok: true, status: 'pausing' });
  assert.strictEqual(s.wrapped.stats.errors, 1);
});

test('an error of the pause action itself reaches the caller and nothing is handed back', () => {
  const s = setup({ answer: () => { throw new Error('database is locked'); } });
  assert.throws(() => s.wrapped('job-1'), /database is locked/);
  assert.deepStrictEqual(s.calls.map(c => c[0]), ['pause']);
});

test('a pause action that answers with a promise is handled the same way', async () => {
  const s = setup({ answer: () => Promise.resolve({ ok: true, status: 'pausing' }) });
  const out = await s.wrapped('job-1');
  assert.deepStrictEqual(out, { ok: true, status: 'pausing' });
  assert.deepStrictEqual(s.calls.map(c => c[0]), ['pause', 'release']);
});

test('it is not wrapped twice and needs both functions', () => {
  const s = setup();
  assert.strictEqual(P.wrapPause(s.wrapped, { release: () => 0 }), s.wrapped);
  assert.strictEqual(s.wrapped.__vfOriginal, s.original);
  assert.throws(() => P.wrapPause(null, { release: () => 0 }), /pause action expected/);
  assert.throws(() => P.wrapPause(() => null, {}), /map release function expected/);
});
