'use strict';
// Run: node --test queue-actions.test.cjs   (module looked up in ../node/ or next to this file)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Q = require([path.join(__dirname, '..', 'node', 'queue-actions.cjs'), path.join(__dirname, 'queue-actions.cjs')].find(p => fs.existsSync(p)));
const JOB = '259d287d-6d4b-4689-b88c-fc90aeac5b90';

// A stand-in for the app's own handlers: same shape and same error text as the stock ones.
const pauseHandler = calls => async function (e, t) { try { calls.push(e.params.id); return t.json({ paused: [], counts: {} }); } catch (r) { return t.status(500).json({ error: 'Failed to pause video' }); } };
const resumeHandler = calls => async function (e, t) { try { calls.push(e.params.id); return t.json({ ok: true }); } catch (r) { return t.status(500).json({ error: 'Failed to resume video' }); } };
const route = (pathName, handle, method = 'post') => ({ route: { path: pathName, methods: { [method]: true }, stack: [{ handle: (req, res, next) => next() }, { handle }] } });
const router = (regexp, stack) => ({ regexp, handle: { stack } });
const QUEUE = /^\/api\/queue\/?(?=\/|$)/i;
function appWith(stack) {
  const app = function () {};
  app._router = { stack };
  return app;
}
const handlesOf = app => () => [{ listeners: () => [() => {}] }, null, { listeners: name => (name === 'request' ? [app] : []) }];

test('the pause handler under /api/queue is found and run with the job id', async () => {
  const calls = [];
  const app = appWith([router(/^\/api\/jobs\/?(?=\/|$)/i, [route('/:id/pause', async () => { throw new Error('wrong route'); })]),
    router(QUEUE, [route('/pause', async () => {}), route('/:id/pause', pauseHandler(calls)), route('/:id/resume', resumeHandler([]))])]);
  const result = await Q.runQueueAction(JOB, 'pause', { handles: handlesOf(app) });
  assert.deepEqual(result, { ok: true, action: 'pause', httpStatus: 200, thrown: null, error: null });
  assert.deepEqual(calls, [JOB]);
  assert.equal(await Q.pauseJob(JOB, { handles: handlesOf(app) }), true);
});

test('resume uses its own handler', async () => {
  const paused = [], resumed = [];
  const app = appWith([router(QUEUE, [route('/:id/pause', pauseHandler(paused)), route('/:id/resume', resumeHandler(resumed))])]);
  assert.equal((await Q.runQueueAction(JOB, 'resume', { handles: handlesOf(app) })).ok, true);
  assert.deepEqual([paused, resumed], [[], [JOB]]);
});

test('a nested router below /api/queue is searched too', async () => {
  const calls = [];
  const app = appWith([router(QUEUE, [router(/^\/?(?=\/|$)/i, [route('/:id/pause', pauseHandler(calls))])])]);
  assert.equal(await Q.pauseJob(JOB, { handles: handlesOf(app) }), true);
  assert.equal(calls.length, 1);
});

test('nothing is called when the handler cannot be identified without doubt', async () => {
  const calls = [];
  const other = async function (e, t) { calls.push(e.params.id); return t.json({}); };           // no stock error text
  const getOnly = route('/:id/pause', pauseHandler(calls), 'get');                                  // wrong method
  for (const stack of [
    [router(QUEUE, [route('/:id/pause', other)])],
    [router(QUEUE, [getOnly])],
    [router(/^\/api\/other\/?(?=\/|$)/i, [route('/:id/pause', pauseHandler(calls))])],              // not under /api/queue
    [router(QUEUE, [route('/:id/pause', pauseHandler(calls)), route('/:id/pause', pauseHandler(calls))])], // two candidates
  ]) {
    const result = await Q.runQueueAction(JOB, 'pause', { handles: handlesOf(appWith(stack)) });
    assert.deepEqual([result.ok, result.why], [false, 'handler not found']);
  }
  assert.deepEqual(calls, []);
});

test('no app, bad job id or unknown action: refused before anything runs', async () => {
  assert.deepEqual(await Q.runQueueAction(JOB, 'pause', { handles: () => [] }), { ok: false, why: 'app not found' });
  const app = appWith([router(QUEUE, [route('/:id/pause', pauseHandler([]))])]);
  for (const id of ['', null, '259d287d', JOB + 'x', "x'; drop"]) assert.equal((await Q.runQueueAction(id, 'pause', { handles: handlesOf(app) })).why, 'bad arguments');
  assert.equal((await Q.runQueueAction(JOB, 'delete', { handles: handlesOf(app) })).why, 'bad arguments');
  assert.equal(await Q.pauseJob('nope', { handles: handlesOf(app) }), false);
});

test('an error answer or a throwing handler is reported as not ok', async () => {
  const refuse = async function (e, t) { try { if (e.params.id) return t.status(409).json({ error: 'Video is not running' }); } catch (r) { return t.status(500).json({ error: 'Failed to pause video' }); } };
  let app = appWith([router(QUEUE, [route('/:id/pause', refuse)])]);
  assert.deepEqual(await Q.runQueueAction(JOB, 'pause', { handles: handlesOf(app) }), { ok: false, action: 'pause', httpStatus: 409, thrown: null, error: 'Video is not running' });
  const boom = async function (e, t) { if (e.params.id) throw new Error('boom'); return t.status(500).json({ error: 'Failed to pause video' }); };
  app = appWith([router(QUEUE, [route('/:id/pause', boom)])]);
  const result = await Q.runQueueAction(JOB, 'pause', { handles: handlesOf(app) });
  assert.deepEqual([result.ok, result.thrown], [false, 'boom']);
  assert.equal(await Q.pauseJob(JOB, { handles: handlesOf(app) }), false);
});

test('an app that keeps its routes in .router (Express 5) works the same', async () => {
  const calls = [];
  const app = function () {};
  app.router = { stack: [router(QUEUE, [route('/:id/pause', pauseHandler(calls))])] };
  assert.equal(await Q.pauseJob(JOB, { handles: handlesOf(app) }), true);
});
