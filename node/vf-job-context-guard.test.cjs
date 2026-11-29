'use strict';
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { install } = require('./vf-job-context-guard.cjs');

function makeJob(aborted = false, reason = null) {
  const controller = new AbortController();
  if (aborted) controller.abort(reason || new Error('aborted'));
  return { controller, tasks: new Map(), registered: true, active: 0, pending: 0 };
}

(async () => {
  const context = new AsyncLocalStorage();
  const jobs = new Map();
  const jobWork = { context, jobs };

  const guard = install({ jobWork, publishGlobal: false });
  assert.ok(guard && guard.active);

  // 1. Active registered job passes through (including when legitimately aborted while still registered!)
  const liveJob = makeJob(false);
  jobs.set('job-live-1', liveJob);
  context.run({ jobId: 'job-live-1', job: liveJob, signal: liveJob.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore()?.jobId, 'job-live-1');
    liveJob.controller.abort(new Error('user canceled'));
    assert.equal(context.getStore()?.signal?.aborted, true, 'active job abort must pass through!');
  });

  // 2. Non-job store (jobId: null) passes through
  const anonJob = makeJob(false);
  context.run({ jobId: null, job: anonJob, signal: anonJob.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore()?.job, anonJob);
  });

  // 3. Ghost store from unregistered (completed) aborted job is blocked!
  const deadJob = makeJob(true, new Error('RP-6070BDF1'));
  // NOT in jobs map (already unregistered via m6r)
  context.run({ jobId: '88e57796-dead', job: deadJob, signal: deadJob.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore(), undefined, 'unregistered ghost job store must be blocked');
  });
  assert.equal(guard.stats.ghostStoresBlocked, 1);
  assert.equal(guard.stats.ghostAbortedBlocked, 1);
  assert.equal(guard.stats.lastBlockedJobId, '88e57796');

  // 4. Superseded store (retried job replaced in jobs Map with fresh controller) is blocked!
  const oldRun = makeJob(true, new Error('old failed run'));
  const newRun = makeJob(false);
  jobs.set('job-retry-1', newRun);
  context.run({ jobId: 'job-retry-1', job: oldRun, signal: oldRun.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore(), undefined, 'superseded old run store must be blocked');
  });
  context.run({ jobId: 'job-retry-1', job: newRun, signal: newRun.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore()?.job, newRun, 'new run store must pass through');
  });

  // 5. Uninstall restores original behavior
  assert.equal(guard.uninstall(), true);
  assert.equal(guard.active, false);
  context.run({ jobId: '88e57796-dead', job: deadJob, signal: deadJob.controller.signal, tasks: new Set() }, () => {
    assert.equal(context.getStore()?.jobId, '88e57796-dead');
  });

  console.log('vf-job-context-guard tests: ALL 5 PASSED');
})();
