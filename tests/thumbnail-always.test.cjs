'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ta = require('../node/thumbnail-always.cjs');

const on = () => ({ enabled: true, noRefRetries: 2, waitSec: 0 });
const ctx = (events = []) => ({ jobId: 'j1', emit: e => events.push(e), checkAbort: () => {} });

test('first run ok: returned as is, one call', async () => {
  const calls = [];
  const w = ta.wrapSetGenerator(async a => { calls.push(a); return [{ path: 'a' }, { path: 'b' }, { path: 'c' }]; }, { readKnob: on });
  const out = await w({ ctx: ctx(), refThumbnailUrl: 'u', scopeId: 'thumbnails' });
  assert.strictEqual(out.length, 3);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(w.stats.okFirst, 1);
});

test('reference run throws: second run without the reference, own scope', async () => {
  const calls = []; const ev = [];
  const w = ta.wrapSetGenerator(async a => {
    calls.push(a);
    if (a.refThumbnailUrl) throw new Error('All configured LLM providers failed');
    return [{ path: 'x' }, { path: 'y' }, { path: 'z' }];
  }, { readKnob: on });
  const out = await w({ ctx: ctx(ev), refThumbnailUrl: 'https://www.youtube.com/watch?v=a', hookFrameReference: { refTitle: 't' }, derivedFromReferenceVideo: true, scopeId: 'thumbnails' });
  assert.strictEqual(out.length, 3);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].refThumbnailUrl, null);
  assert.strictEqual(calls[1].hookFrameReference, null);
  assert.strictEqual(calls[1].derivedFromReferenceVideo, false);
  assert.strictEqual(calls[1].scopeId, 'thumbnails-noref1');
  assert.ok(ev.some(e => e.level === 'warn' && /without the reference/.test(e.message)));
  assert.strictEqual(w.stats.savedNoRef, 1);
});

test('empty result counts as failure; regen scope kept as prefix', async () => {
  const calls = [];
  const w = ta.wrapSetGenerator(async a => { calls.push(a); return a.refThumbnailUrl ? [] : [{ path: 'p' }]; }, { readKnob: on });
  const out = await w({ ctx: ctx(), refThumbnailUrl: 'u', scopeId: 'thumbnails-regen-set-1' });
  assert.deepStrictEqual(out, [{ path: 'p' }]);
  assert.strictEqual(calls[1].scopeId, 'thumbnails-regen-set-1-noref1');
});

test('all tries fail: last error thrown, waits between no-ref tries', async () => {
  const slept = []; let n = 0;
  const w = ta.wrapSetGenerator(async () => { n += 1; throw new Error('boom ' + n); },
    { readKnob: () => ({ enabled: true, noRefRetries: 2, waitSec: 5 }), sleep: async ms => { slept.push(ms); } });
  await assert.rejects(w({ ctx: ctx(), refThumbnailUrl: 'u' }), /boom 3/);
  assert.strictEqual(n, 3);
  assert.deepStrictEqual(slept, [5000]);
  assert.strictEqual(w.stats.failedAll, 1);
});

test('abort is not retried', async () => {
  let n = 0;
  const w = ta.wrapSetGenerator(async () => { n += 1; const e = new Error('aborted'); e.name = 'AbortError'; throw e; }, { readKnob: on });
  await assert.rejects(w({ ctx: ctx(), refThumbnailUrl: 'u' }), /aborted/);
  assert.strictEqual(n, 1);
});

test('canceled job (checkAbort throws) is not retried', async () => {
  let n = 0;
  const w = ta.wrapSetGenerator(async () => { n += 1; throw new Error('x'); }, { readKnob: on });
  await assert.rejects(w({ ctx: { emit() {}, checkAbort: () => { throw new Error('canceled'); } }, refThumbnailUrl: 'u' }), /x/);
  assert.strictEqual(n, 1);
});

test('knob off: plain pass-through, error unchanged', async () => {
  let n = 0;
  const w = ta.wrapSetGenerator(async () => { n += 1; throw new Error('off'); }, { readKnob: () => ({ enabled: false }) });
  await assert.rejects(w({ ctx: ctx(), refThumbnailUrl: 'u' }), /off/);
  assert.strictEqual(n, 1);
});

test('no reference at all: still retried (title/script path)', async () => {
  let n = 0;
  const w = ta.wrapSetGenerator(async () => { n += 1; if (n === 1) throw new Error('writer failed'); return [{ path: 'q' }]; }, { readKnob: on });
  const out = await w({ ctx: ctx(), refThumbnailUrl: null });
  assert.strictEqual(out.length, 1);
  assert.strictEqual(n, 2);
});

test('wrapping twice is a no-op; readKnob clamps values', () => {
  const f = async () => [];
  const w = ta.wrapSetGenerator(f);
  assert.strictEqual(ta.wrapSetGenerator(w), w);
  const fs = require('fs'); const os = require('os'); const p = require('path').join(os.tmpdir(), 'ta-knob.json');
  fs.writeFileSync(p, JSON.stringify({ enabled: true, noRefRetries: 99, waitSec: 30 }));
  assert.deepStrictEqual(ta.readKnob(p), { enabled: true, noRefRetries: 2, waitSec: 30 });
  assert.deepStrictEqual(ta.readKnob(p + '.missing'), { ...ta.DEFAULTS });
});

function fakeNative(have, extra = {}) {
  const events = []; const genCalls = []; let stored = JSON.stringify(have);
  const db = {
    prepare: sql => ({
      get: () => ({ thumbnails_json: stored }),
      run: (json) => { if (/UPDATE pipeline_jobs/.test(sql)) stored = json; },
    }),
    transaction: fn => () => fn(),
  };
  const native = {
    loadJob: () => ({ job: { status: 'completed', generation_snapshot_json: '{"thumbnailVariantsCount":3}' }, pipeline: { project_slug: 'slug', thumbnails_json: stored } }),
    prior: () => ({ intake: { videoTitle: 'T', referenceThumbnailUrl: 'https://youtu.be/x' } }),
    emit: e => events.push(e),
    parseSnapshot: j => JSON.parse(j),
    setDir: (s, id) => `/p/${s}/${id}`,
    db: () => db,
    nowIso: () => '2026-12-20T00:00:00Z',
    ref: i => ({ url: i.referenceThumbnailUrl || null, derivedFromReferenceVideo: false }),
    uuid: () => 'u1',
    generator: async a => { genCalls.push(a); return Array.from({ length: a.ctx.generationSnapshot.thumbnailVariantsCount }, (_, k) => ({ path: `/new/${k}.jpg`, variantId: k + 1 })); },
    ...extra,
  };
  return { native, events, genCalls, stored: () => JSON.parse(stored) };
}

test('top-up: 1 of 3 -> only 2 new, existing kept first', async () => {
  const f = fakeNative([{ path: '/old/a.jpg', variantId: 1 }]);
  const t = ta.createTopUp(f.native, { readKnob: () => ({ enabled: true, noRefRetries: 2, waitSec: 0 }) });
  const r = await t.run('j');
  assert.deepStrictEqual(r, { added: 2, have: 3, want: 3 });
  assert.strictEqual(f.genCalls[0].ctx.generationSnapshot.thumbnailVariantsCount, 2);
  assert.strictEqual(f.genCalls[0].persistEach, false);
  assert.deepStrictEqual(f.stored().map(x => x.path), ['/old/a.jpg', '/new/0.jpg', '/new/1.jpg']);
});

test('top-up: full set -> nothing generated; 0 -> full count', async () => {
  const full = fakeNative([{ path: 'a' }, { path: 'b' }, { path: 'c' }]);
  assert.deepStrictEqual(await ta.createTopUp(full.native).run('j'), { added: 0, have: 3, want: 3 });
  assert.strictEqual(full.genCalls.length, 0);
  const none = fakeNative([]);
  const r = await ta.createTopUp(none.native).run('j');
  assert.strictEqual(r.added, 3);
  assert.strictEqual(none.genCalls[0].ctx.generationSnapshot.thumbnailVariantsCount, 3);
});

test('top-up: reference broken -> retried without reference', async () => {
  const f = fakeNative([{ path: 'a' }, { path: 'b' }], {
    generator: async a => { if (a.refThumbnailUrl) throw new Error('clipvault did not return thumbnailDownloadUrl'); return [{ path: '/n.jpg' }]; },
  });
  const r = await ta.createTopUp(f.native, { readKnob: () => ({ enabled: true, noRefRetries: 2, waitSec: 0 }) }).run('j');
  assert.deepStrictEqual(r, { added: 1, have: 3, want: 3 });
});

test('top-up start/status: async, at most 2 running, failure recorded', async () => {
  const f = fakeNative([], { generator: () => new Promise(() => {}) });
  const t = ta.createTopUp(f.native);
  assert.strictEqual(t.start('a').status, 'started');
  assert.strictEqual(t.start('a').status, 'running');
  assert.strictEqual(t.start('b').status, 'started');
  assert.strictEqual(t.start('c').status, 'busy');
  const g = fakeNative([], { loadJob: () => ({ job: { status: 'running' }, pipeline: { project_slug: 's' } }) });
  const t2 = ta.createTopUp(g.native);
  t2.start('x'); await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(t2.status('x').status, 'failed');
  assert.match(t2.status('x').error, /not_finished/);
});
