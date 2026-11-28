'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createJobPriority, rankKey, effectiveBasis, phaseFraction } = require('../node/job-priority.cjs');

const row = { started_at: '2026-11-28T19:00:00Z', queued_at: '2026-11-26T11:20:00Z' };

test('true planning job (completedSegments=0 or null) keeps Tier 0 under earlyPhasePriority', () => {
  for (const cs of [0, null, undefined]) {
    const d = { basis: 'planning', completedSegments: cs, totalSegments: null, plannedChunks: 16, totalChunks: 109 };
    assert.equal(effectiveBasis(d), 'planning');
    const key = rankKey('plan-job', d, row, { early: true });
    assert.match(key, /^0\|/, `expected Tier 0 for completedSegments=${cs}, got ${key}`);
  }
});

test('planning regression with completedSegments > 0 and totalSegments=null stays Tier 4 (4|xx)', () => {
  const regressed = { basis: 'planning', completedSegments: 14, totalSegments: null, plannedChunks: 91, totalChunks: 91 };
  assert.equal(effectiveBasis(regressed), 'segments');
  assert.equal(phaseFraction(regressed), 0);
  const regKey = rankKey('reg-job', regressed, row, { early: true });
  assert.match(regKey, /^4\|20\|/, `expected Tier 4 bucket 20, got ${regKey}`);

  const asmKey = rankKey('asm-job', { basis: 'assembly', progress: 0.9 }, row, { early: true });
  const compKey = rankKey('comp-job', { basis: 'chunk-composition', completedChunks: 50, totalChunks: 60 }, row, { early: true });
  const seg90Key = rankKey('seg90-job', { basis: 'segments', completedSegments: 450, totalSegments: 500 }, row, { early: true });
  assert.ok(asmKey < regKey, 'assembly must outrank planning-regression job');
  assert.ok(compKey < regKey, 'chunk-composition must outrank planning-regression job');
  assert.ok(seg90Key < regKey, '90%-done segments job must outrank planning-regression job');
});

test('planning regression with completedSegments > 0 and finite totalSegments uses segments fraction', () => {
  const d = { basis: 'planning', completedSegments: 100, totalSegments: 200, plannedChunks: 50, totalChunks: 50 };
  assert.equal(effectiveBasis(d), 'segments');
  assert.equal(phaseFraction(d), 0.5);
  assert.match(rankKey('j', d, row, { early: true }), /^4\|10\|/);
  assert.match(rankKey('j', d, row, { early: false }), /^2\|10\|/);
});

test('createJobPriority tick never promotes completedSegments > 0 planning job to Tier 0', () => {
  const jobs = new Map([
    ['truePlan', { priority: 'x' }],
    ['regressed', { priority: 'x' }],
    ['done90', { priority: 'x' }],
  ]);
  const lane = { waiters: [
    { jobId: 'truePlan', priority: 'x', seq: 1 },
    { jobId: 'regressed', priority: 'x', seq: 2 },
    { jobId: 'done90', priority: 'x', seq: 3 },
  ] };
  const details = {
    truePlan: { basis: 'planning', completedSegments: 0, totalSegments: null, plannedChunks: 10, totalChunks: 100 },
    regressed: { basis: 'planning', completedSegments: 14, totalSegments: null, plannedChunks: 91, totalChunks: 91 },
    done90: { basis: 'segments', completedSegments: 450, totalSegments: 500 },
  };
  const jp = createJobPriority({
    getJobs: () => jobs, getLanes: () => new Map([['siglip', lane]]),
    progress: id => details[id], getDb: () => null,
    setTimer: () => ({}), clearTimer: () => {},
    settings: () => ({ earlyPhasePriority: true, shortVideoPriority: false }),
  });
  jp.tick();
  assert.match(jobs.get('truePlan').priority, /^0\|/);
  assert.match(jobs.get('regressed').priority, /^4\|/);
  assert.match(jobs.get('done90').priority, /^4\|02\|/);
  assert.ok(jobs.get('done90').priority < jobs.get('regressed').priority);
  assert.equal(lane.waiters[1].priority, jobs.get('regressed').priority);
});
