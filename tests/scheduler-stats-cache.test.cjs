const assert = require('node:assert');
const { install } = require(process.argv[2] || './scheduler-stats-cache.cjs');
let clock = 1000, calls = 0, cfg = { enabled: true, ttlMs: 1000 };
const scheduler = { stats(jobId = null) { calls++; return { ffmpeg: { active: calls, queued: 5, resources: { ffmpeg: 1 } }, llm: { active: 2 }, job: jobId }; } };
const native = scheduler.stats;
const h = install(scheduler, { now: () => clock, knob: () => cfg, publishGlobal: false });
const a = scheduler.stats('job-1'); const b = scheduler.stats('job-1');
assert.strictEqual(calls, 1); assert.deepStrictEqual(a, b); assert.notStrictEqual(a, b); assert.notStrictEqual(a.ffmpeg, b.ffmpeg);
a.ffmpeg.active = 99; a.extra = 1; assert.strictEqual(scheduler.stats('job-1').ffmpeg.active, 1); assert.strictEqual(scheduler.stats('job-1').extra, undefined);
scheduler.stats('job-2'); assert.strictEqual(calls, 2);
scheduler.stats(); scheduler.stats(null); scheduler.stats(undefined); assert.strictEqual(calls, 3);
clock += 999; scheduler.stats('job-1'); assert.strictEqual(calls, 3);
clock += 2; assert.strictEqual(scheduler.stats('job-1').ffmpeg.active, 4); assert.strictEqual(calls, 4);
clock -= 5000; scheduler.stats('job-1'); assert.strictEqual(calls, 5);            // clock went backwards: recompute
scheduler.stats('job-1', 'x'); scheduler.stats({}); assert.strictEqual(calls, 7); assert.strictEqual(h.counters.passThrough, 2);
cfg = { enabled: false, ttlMs: 1000 }; scheduler.stats('job-1'); scheduler.stats('job-1'); assert.strictEqual(calls, 9);
cfg = { enabled: true, ttlMs: 1000 };
assert.strictEqual(install(scheduler, { publishGlobal: false }), h);                 // idempotent
assert.strictEqual(h.restore(), true); assert.strictEqual(scheduler.stats, native);
console.log('scheduler-stats-cache: 14 checks ok, hits', h.counters.hits, 'misses', h.counters.misses);
