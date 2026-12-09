'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../node/chunk-auth-retry.cjs');

class AuthUnavailable extends Error {
  constructor(retryAt = null) {
    super('Render authorization is temporarily unavailable. Your files are safe; retry shortly. Reference: RP-TEST');
    this.name = 'RenderAuthorizationUnavailableError'; this.code = 'authorization_unavailable'; this.retryable = true; this.retryAt = retryAt;
  }
}
const START = Date.parse('2026-11-30T07:14:15Z');
const cfg = over => () => ({ ...C.DEFAULTS, ...over });
// Virtual clock: sleep only advances the time, so tests run instantly.
function clock(start = START) {
  let t = start; const slept = [];
  return { now: () => t, sleep: async ms => { slept.push(ms); t += ms; }, slept, total: () => slept.reduce((a, b) => a + b, 0) };
}
// A chunk with its segments in a tiny stand-in for the database handle.
function chunkArgs({ segments = ['succeeded', 'succeeded', 'succeeded'], aborted = () => false, avatarPlanning = false } = {}) {
  const events = []; const rowReads = [];
  const db = { prepare(sql) {
    return { get(id) {
      if (/FROM segments/.test(sql)) return { total: segments.length, open: segments.filter(s => s !== 'succeeded').length };
      if (/FROM chunks/.test(sql)) { rowReads.push(id); return { id, idx: 90, status: 'rendering', step: 'render', fresh: rowReads.length }; }
      throw new Error('unexpected sql: ' + sql);
    } };
  } };
  const ctx = { db, emit: e => events.push(e), checkAbort() { if (aborted()) { const e = new Error('Render job stopped'); e.name = 'PipelineCanceledError'; throw e; } } };
  return { args: { ctx, row: { id: 'chunk-90', idx: 90, status: 'pending' }, jobId: '259d287d-6d4b-4689-b88c-fc90aeac5b90', avatarPlanning }, events, rowReads, segments };
}
function worker(outcomes) {
  const calls = [];
  const fn = async args => { calls.push(args); const next = outcomes.shift(); if (next instanceof Error) throw next; return next; };
  return { fn, calls };
}

test('a chunk that works is passed through untouched', async () => {
  const c = clock(); const { args } = chunkArgs(); const w = worker([{ ok: 1 }]);
  const wrapped = C.wrapChunk(w.fn, { ...c, read: cfg(), log() {} });
  assert.deepStrictEqual(await wrapped(args), { ok: 1 });
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(w.calls[0], args);
  assert.strictEqual(c.total(), 0);
  assert.deepStrictEqual({ waits: wrapped.stats.waits, recovered: wrapped.stats.recovered }, { waits: 0, recovered: 0 });
});

test('the case of 2026-11-30: segments done, authorization away, back after the time the app named', async () => {
  const c = clock(); const { args, events, rowReads } = chunkArgs(); const beats = [];
  const retryAt = new Date(START + 180000).toISOString(); // the licence layer asks again three minutes after the first failure
  const w = worker([new AuthUnavailable(retryAt), { rendered: true }]);
  const logs = [];
  const wrapped = C.wrapChunk(w.fn, { ...c, read: cfg(), log: m => logs.push(m),
    patient: jobId => ({ heartbeat: () => beats.push(jobId), end: () => beats.push('end') }) });
  assert.deepStrictEqual(await wrapped(args), { rendered: true });
  assert.strictEqual(w.calls.length, 2);
  assert.strictEqual(c.total(), 185000); // three minutes plus the 5 s margin
  assert.ok(c.slept.every(ms => ms <= 5000));
  // The second run gets the chunk row as it is in the database now.
  assert.deepStrictEqual(rowReads, ['chunk-90']);
  assert.strictEqual(w.calls[1].row.fresh, 1);
  assert.strictEqual(w.calls[1].ctx, args.ctx);
  // The stall watchdog is kept informed during the whole wait and released afterwards.
  assert.strictEqual(beats.filter(b => b === args.jobId).length, 37);
  assert.strictEqual(beats[beats.length - 1], 'end');
  assert.deepStrictEqual({ waits: wrapped.stats.waits, recovered: wrapped.stats.recovered, gaveUp: wrapped.stats.gaveUp, waiting: wrapped.stats.waiting, lastJob: wrapped.stats.lastJob, lastChunk: wrapped.stats.lastChunk },
    { waits: 1, recovered: 1, gaveUp: 0, waiting: 0, lastJob: '259d287d', lastChunk: 90 });
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /^\[vf-chunk-auth-retry\] 259d287d Chunk 90: render authorization is temporarily unavailable/);
  assert.deepStrictEqual(events.map(e => e.level), ['warn', 'info']);
  assert.match(events[1].message, /Chunk 90: render authorization is back after 185 s/);
  assert.strictEqual(events[0].chunkId, 'chunk-90');
});

test('a second locked window is waited out too, and the log line is written once', async () => {
  const c = clock(); const { args } = chunkArgs(); const logs = [];
  const w = worker([new AuthUnavailable(new Date(START + 180000).toISOString()), new AuthUnavailable(new Date(START + 360000).toISOString()), 'done']);
  const wrapped = C.wrapChunk(w.fn, { ...c, read: cfg(), log: m => logs.push(m) });
  assert.strictEqual(await wrapped(args), 'done');
  assert.strictEqual(w.calls.length, 3);
  assert.strictEqual(c.total(), 185000 + 180000); // second wait: until minute six plus margin = 180 s after the first wait ended
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(wrapped.stats.waits, 2);
  assert.strictEqual(wrapped.stats.recovered, 1);
});

test('segments still open: no second run, the error goes up as before', async () => {
  for (const segments of [['succeeded', 'rendering', 'succeeded'], ['pending'], []]) {
    const c = clock(); const { args } = chunkArgs({ segments }); const error = new AuthUnavailable();
    const w = worker([error]);
    const wrapped = C.wrapChunk(w.fn, { ...c, read: cfg(), log() {} });
    await assert.rejects(wrapped(args), e => e === error);
    assert.strictEqual(w.calls.length, 1);
    assert.strictEqual(c.total(), 0);
    assert.strictEqual(wrapped.stats.openSegments, 1);
  }
});

test('other errors, pauses, stops and denials are never held', async () => {
  const pause = Object.assign(new AuthUnavailable(), { pauseRun: true }); // the dispatcher gave up after its own 30 minutes
  const abort = Object.assign(new Error('x'), { abortRun: true, cause: new AuthUnavailable() });
  const canceled = Object.assign(new Error('Job canceled'), { name: 'PipelineCanceledError' });
  const paused = Object.assign(new Error('paused'), { name: 'PipelinePausedError', cause: new AuthUnavailable() });
  const denied = Object.assign(new Error('Media preprocessing could not complete for this render'), { name: 'RenderPermitDeniedError', code: 'render_permit_denied' });
  const notRetryable = Object.assign(new AuthUnavailable(), { retryable: false });
  const other = new Error('ffmpeg exited with code 1');
  for (const error of [pause, abort, canceled, paused, denied, notRetryable, other]) {
    const c = clock(); const { args } = chunkArgs(); const w = worker([error]);
    const wrapped = C.wrapChunk(w.fn, { ...c, read: cfg(), log() {} });
    await assert.rejects(wrapped(args), e => e === error);
    assert.strictEqual(w.calls.length, 1, error.name + ' ' + error.message);
    assert.strictEqual(c.total(), 0);
  }
});

test('the error is found when another error wraps it', async () => {
  const llm = Object.assign(new Error('LLM call not sent: render authorization for this job is unavailable (licence permit gate)'), { code: 'authorization_unavailable', provider: 'llm' });
  llm.cause = new AuthUnavailable('2026-11-30T07:17:15.000Z');
  const wrapper = new Error('overlay planner failed', { cause: llm });
  assert.deepStrictEqual(C.findAuth(wrapper), { retryAt: Date.parse('2026-11-30T07:17:15.000Z') });
  const all = Object.assign(new Error('all providers failed'), { causes: [new Error('rate limited'), new AuthUnavailable('2026-11-30T07:20:00Z')] });
  assert.deepStrictEqual(C.findAuth(all), { retryAt: Date.parse('2026-11-30T07:20:00Z') });
  assert.deepStrictEqual(C.findAuth(new Error('Chunk failed: Render authorization is temporarily unavailable. Your files are safe; retry shortly. Reference: RP-1')), { retryAt: null });
  assert.strictEqual(C.findAuth(new Error('render permit denied')), null);
  assert.strictEqual(C.findAuth(null), null);
  const loop = new Error('a'); loop.cause = loop;
  assert.strictEqual(C.findAuth(loop), null);
});

test('it gives up after the maximum wait and the error goes up', async () => {
  const c = clock(); const { args } = chunkArgs();
  const errors = Array.from({ length: 40 }, () => new AuthUnavailable());
  const last = [];
  const fn = async () => { const e = errors.shift(); last.push(e); throw e; };
  const wrapped = C.wrapChunk(fn, { ...c, read: cfg({ maxWaitMinutes: 10 }), log() {} });
  await assert.rejects(wrapped(args), e => e === last[last.length - 1]);
  assert.ok(c.total() >= 600000 && c.total() < 600000 + 240000, String(c.total()));
  assert.strictEqual(wrapped.stats.gaveUp, 1);
  assert.strictEqual(wrapped.stats.recovered, 0);
  assert.strictEqual(wrapped.stats.waiting, 0);
});

test('a video stopped during the wait leaves at once with its own error', async () => {
  const c = clock(); let stop = false;
  const { args } = chunkArgs({ aborted: () => stop });
  const beats = [];
  const sleep = async ms => { await c.sleep(ms); if (c.total() >= 20000) stop = true; };
  const w = worker([new AuthUnavailable(new Date(START + 180000).toISOString())]);
  const wrapped = C.wrapChunk(w.fn, { now: c.now, sleep, read: cfg(), log() {}, patient: () => ({ heartbeat() {}, end: () => beats.push('end') }) });
  await assert.rejects(wrapped(args), e => e.name === 'PipelineCanceledError');
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(c.total(), 20000);
  assert.deepStrictEqual(beats, ['end']);
  assert.strictEqual(wrapped.stats.waiting, 0);
});

test('switched off, avatar planning and broken helpers keep the old behaviour', async () => {
  const error = new AuthUnavailable();
  let c = clock(); let made = chunkArgs(); let w = worker([error]);
  await assert.rejects(C.wrapChunk(w.fn, { ...c, read: cfg({ enabled: false }), log() {} })(made.args), e => e === error);
  assert.strictEqual(c.total(), 0);

  c = clock(); made = chunkArgs({ avatarPlanning: true }); w = worker([error]);
  await assert.rejects(C.wrapChunk(w.fn, { ...c, read: cfg(), log() {} })(made.args), e => e === error);
  assert.strictEqual(c.total(), 0);

  // No database handle: it cannot tell whether a second run is safe, so there is none.
  c = clock(); w = worker([error]);
  await assert.rejects(C.wrapChunk(w.fn, { ...c, read: cfg(), log() {} })({ ctx: {}, row: { id: 'x', idx: 1 }, jobId: 'j' }), e => e === error);
  assert.strictEqual(c.total(), 0);

  // A config reader, a logger, an event sink and a patient registry that throw do not break the chunk.
  c = clock(); made = chunkArgs(); made.args.ctx.emit = () => { throw new Error('emit broke'); };
  w = worker([new AuthUnavailable(), 'ok']);
  const wrapped = C.wrapChunk(w.fn, { ...c, read: () => { throw new Error('config broke'); }, log: () => { throw new Error('log broke'); }, patient: () => { throw new Error('registry broke'); } });
  assert.strictEqual(await wrapped(made.args), 'ok');
  assert.strictEqual(c.total(), 30000); // default minimum delay
});

test('delays: the time the app named plus margin, bounded; else doubling from the minimum', () => {
  const now = START; const d = C.DEFAULTS;
  assert.strictEqual(C.delayMs({ retryAt: now + 180000 }, 0, d, now), 185000);
  assert.strictEqual(C.delayMs({ retryAt: now + 900000 }, 0, d, now), 240000); // never longer than the maximum in one go
  assert.strictEqual(C.delayMs({ retryAt: now + 1000 }, 3, d, now), 30000);    // never shorter than the minimum
  assert.strictEqual(C.delayMs({ retryAt: now - 5000 }, 0, d, now), 30000);    // a time in the past: start from the minimum
  assert.deepStrictEqual([0, 1, 2, 3, 9].map(n => C.delayMs({ retryAt: null }, n, d, now)), [30000, 60000, 120000, 240000, 240000]);
});

test('config: defaults, bad values, and wrapping twice', () => {
  assert.deepStrictEqual(C.readConfig('/nope', () => { throw new Error('missing'); }), { ...C.DEFAULTS });
  assert.deepStrictEqual(C.readConfig('x', () => '{"enabled":false,"maxWaitMinutes":"12","minDelaySec":-1,"maxDelaySec":10,"marginSec":0}'),
    { enabled: false, maxWaitMinutes: 12, minDelaySec: 30, maxDelaySec: 30, marginSec: 0 });
  assert.deepStrictEqual(C.readConfig('x', () => 'not json'), { ...C.DEFAULTS });
  const fn = async () => 1; const once = C.wrapChunk(fn);
  assert.strictEqual(C.wrapChunk(once), once);
  assert.strictEqual(once.__vfOriginal, fn);
  assert.throws(() => C.wrapChunk(null), TypeError);
});

// --- diagnostics of 2026-12-01 ---
test('diagnostics: calls are counted; an error with the authorization text that is not taken is remembered by shape only', async () => {
  class Odd extends Error {
    constructor() {
      super('Render authorization is temporarily unavailable. Your files are safe; retry shortly. Reference: RP-SECRET');
      this.name = 'RenderAuthorizationUnavailableError'; this.code = 'authorization_unavailable'; this.abortRun = true;
      this.retryAt = '2026-12-01T05:33:00Z'; this.permit = { token: 'do-not-copy' };
    }
  }
  const wrapped = C.wrapChunk(async () => { throw new Odd(); }, { sleep: async () => {}, read: () => ({ ...C.DEFAULTS }) });
  await assert.rejects(() => wrapped({ jobId: 'a0e25eae-0000', row: { id: 'c1', idx: 3 }, ctx: {} }), /temporarily unavailable/);
  assert.strictEqual(wrapped.stats.calls, 1);
  assert.strictEqual(wrapped.stats.errors, 1);
  assert.strictEqual(wrapped.stats.unrecognised, 1);
  assert.strictEqual(wrapped.stats.waits, 0);
  const seen = wrapped.stats.lastUnrecognised;
  assert.deepStrictEqual([seen.job, seen.chunk, seen.avatarPlanning], ['a0e25eae', 3, false]);
  assert.deepStrictEqual([seen.shape.ctor, seen.shape.name, seen.shape.code, seen.shape.abortRun, seen.shape.stop, seen.shape.hasRetryAt, seen.shape.textMatches],
    ['Odd', 'RenderAuthorizationUnavailableError', 'authorization_unavailable', true, true, true, true]);
  assert.ok(seen.shape.keys.includes('permit'), 'property names are listed');
  const flat = JSON.stringify(wrapped.stats);
  assert.ok(!flat.includes('do-not-copy') && !flat.includes('RP-SECRET') && !flat.includes('2026-12-01T05:33:00Z'), 'no values are copied');
});

test('diagnostics: other errors only count as errors; the shape follows the cause chain three deep', async () => {
  const wrapped = C.wrapChunk(async () => { throw new Error('ffmpeg exited with code 1'); }, { sleep: async () => {}, read: () => ({ ...C.DEFAULTS }) });
  await assert.rejects(() => wrapped({ jobId: 'j', row: { id: 'c', idx: 1 }, ctx: {} }), /ffmpeg/);
  assert.deepStrictEqual([wrapped.stats.calls, wrapped.stats.errors, wrapped.stats.unrecognised, wrapped.stats.lastUnrecognised], [1, 1, 0, null]);
  let error = new Error('level 0');
  for (let depth = 1; depth <= 6; depth += 1) error = Object.assign(new Error('level ' + depth), { cause: error });
  const seen = C.shape(error);
  assert.strictEqual(seen.cause.cause.cause.cause, 'deeper');
  assert.strictEqual(C.shape('text'), 'string');
  assert.strictEqual(C.shape(null), 'object');
});

test('diagnostics: a stats object of the first version gets the new counters, a normal wait still counts as before', async () => {
  const old = { waits: 0, recovered: 0, gaveUp: 0, openSegments: 0, waiting: 0, lastAt: null, lastJob: null, lastChunk: null };
  let runs = 0;
  const db = { prepare: sql => ({ get: () => (sql.includes('FROM segments') ? { total: 2, open: 0 } : { id: 'c1', idx: 4 }) }) };
  const wrapped = C.wrapChunk(async () => { runs += 1; if (runs === 1) throw new AuthUnavailable(); return 'done'; },
    { sleep: async () => {}, read: () => ({ ...C.DEFAULTS }), stats: old });
  assert.strictEqual(await wrapped({ jobId: 'j1', row: { id: 'c1', idx: 4 }, ctx: { db } }), 'done');
  assert.strictEqual(wrapped.stats, old);
  assert.deepStrictEqual([old.calls, old.errors, old.unrecognised, old.waits, old.recovered], [1, 0, 0, 1, 1]);
});
