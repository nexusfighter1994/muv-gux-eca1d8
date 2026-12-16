'use strict';
// Tests for node/english-query.cjs (english-query-v1, 2026-12-16).
const test = require('node:test');
const assert = require('node:assert');
const eq = require('../node/english-query.cjs');

const ctx = (on = true) => ({ knob: () => ({ enabled: on }), stats: eq.newStats(), flush: () => {} });
const KO = ['1997 외환위기 한국 금융 기록영상', 'IMF 위기 한국 은행 기록 영상', '한국 외환위기 1997 뉴스 자료화면'];

test('all native: the writer is asked in English and its first English query replaces the last native one', async () => {
  const c = ctx(); const asked = [];
  const r = await eq.ensure({ queries: KO, destockdQueries: [] }, { language: 'Korean', jobId: 'j', srtSegment: 's' },
    async (a) => { asked.push(a); return { queries: ['한국어', 'Seoul bank crowd 1997 archive footage', 'x'] }; }, c);
  assert.strictEqual(asked[0].language, 'English');
  assert.strictEqual(asked[0].destockd, false);
  assert.strictEqual(asked[0].srtSegment, 's');
  assert.deepStrictEqual(r.queries, [KO[0], KO[1], 'Seoul bank crowd 1997 archive footage']);
  assert.deepStrictEqual(r.destockdQueries, []);
  assert.strictEqual(c.stats.added, 1);
});

test('mixed queries, English jobs, the switch and errors leave the queries alone', async () => {
  let calls = 0; const ask = async () => { calls += 1; return { queries: ['a b c'] }; };
  const mixed = { queries: [KO[0], 'Seoul skyline 1990s'] };
  assert.strictEqual(await eq.ensure(mixed, { language: 'Korean' }, ask, ctx()), mixed);
  const en = { queries: KO };
  assert.strictEqual(await eq.ensure(en, { language: 'English' }, ask, ctx()), en);
  assert.strictEqual(await eq.ensure(en, { language: 'Korean' }, ask, ctx(false)), en);
  assert.strictEqual(calls, 0);
  const c = ctx();
  assert.strictEqual(await eq.ensure(en, { language: 'Korean' }, async () => { throw new Error('llm'); }, c), en);
  assert.strictEqual(c.stats.errors, 1);
  const d = ctx();
  assert.strictEqual(await eq.ensure(en, { language: 'Japanese' }, async () => ({ queries: ['山一證券'] }), d), en);
  assert.strictEqual(d.stats.noEnglish, 1);
  assert.strictEqual(await eq.ensure(null, { language: 'Korean' }, ask, ctx()), null);
});

test('first-run deps wrap the chunk cache, the writer and the follow-up writer', async () => {
  const stats = eq.newStats();
  const writer = async (a) => (a.language === 'English' ? { queries: ['office workers 1990s Tokyo'] } : { queries: ['山一證券 記録映像', '山一證券 社員', '山一證券 本社'] });
  const fallbackWriter = async (a) => (a.language === 'English' ? { queries: ['stock exchange floor'] } : { queries: ['山一證券 破綻'] });
  const f = eq.makeFirstRunDeps({ writer, fallbackWriter, knob: () => ({ enabled: true }), stats, flush: () => {} });
  const cache = { stats: { served: 1 }, footageQueries: async (a) => (a.segmentKey === 'miss' ? null : { queries: ['山一證券 顧客資産', '山一證券 清算'] }) };
  const d = f({ jobId: 'job1' }, { chunkSearchTerms: cache });
  const hit = await d.chunkSearchTerms.footageQueries({ segmentKey: 'a', language: 'Japanese' });
  assert.deepStrictEqual(hit.queries, ['山一證券 顧客資産', 'office workers 1990s Tokyo']);
  assert.strictEqual(await d.chunkSearchTerms.footageQueries({ segmentKey: 'miss', language: 'Japanese' }), null);
  assert.strictEqual(d.chunkSearchTerms.stats.served, 1);
  const w = await d.ytQueryWriter({ language: 'Japanese' });
  assert.strictEqual(w.queries[2], 'office workers 1990s Tokyo');
  const fb = await d.ytQueryFallback({ language: 'Japanese', previousQueries: 'x' });
  assert.deepStrictEqual(fb.queries, ['stock exchange floor']);
  assert.strictEqual(stats.added, 3);
  assert.strictEqual(stats.lastAdded.jobId, null);   // the follow-up writer args carry no jobId in this test
  assert.deepStrictEqual(eq.makeFirstRunDeps({ writer, knob: () => ({ enabled: false }), stats, flush: () => {} })({}, {}), {});
});
