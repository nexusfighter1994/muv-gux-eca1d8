'use strict';
// v25h: a Surplus 503 "no_healthy_sellers" (dry market) goes on as 404 so the native breaker does not count it
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../node/surplus-model-keys.cjs');
const guard = require('../node/openai-images-only.cjs');

const SURPLUS = 'https://api.surplusintelligence.ai/v1/chat/completions';
const DRY = JSON.stringify({ error: { type: 'service_unavailable', code: 'no_healthy_sellers',
  message: "No available sellers for model 'deepseek-v4.1-flash' (337 offer(s) below your minimum 80% discount)" } });
const OTHER = JSON.stringify({ error: { type: 'service_unavailable', code: 'upstream_overloaded', message: 'try again' } });

// the bundle's breaker rule (bqo + QDe, dist/index.mjs 18.12.): network/timeout codes, 408, 425, 429 and 5xx count
function countsForBreaker(status) { return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599); }

function fakeFetch(status, body, extraHeaders = {}) {
  const calls = [];
  const f = async (input, init) => {
    calls.push({ input, init });
    return new Response(body, { status, headers: { 'content-type': 'application/json', 'retry-after': '1', ...extraHeaders } });
  };
  f.calls = calls;
  return f;
}
function freshStats() { return { seen: 0, rewritten: 0, kept: 0, errors: 0, lastAt: null, lastError: null }; }

test('dry-market 503 from Surplus goes on as 404 with the same body', async () => {
  const stats = freshStats();
  const f = M.withMarketMissStatus(fakeFetch(503, DRY, { 'content-length': String(DRY.length) }), { enabled: () => true, stats });
  const res = await f(SURPLUS, { method: 'POST', body: '{}' });
  assert.equal(res.status, 404);
  assert.equal(countsForBreaker(res.status), false);
  assert.equal(await res.text(), DRY);
  assert.equal(res.headers.get('retry-after'), '1');
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(M.isMarketMiss({ detail: { body: DRY } }), true);
  assert.deepEqual([stats.seen, stats.rewritten, stats.kept], [1, 1, 0]);
});

test('any other Surplus 503 stays 503 and its body is still readable', async () => {
  const stats = freshStats();
  const f = M.withMarketMissStatus(fakeFetch(503, OTHER), { enabled: () => true, stats });
  const res = await f(SURPLUS, { method: 'POST' });
  assert.equal(res.status, 503);
  assert.equal(countsForBreaker(res.status), true);
  assert.equal(await res.text(), OTHER);
  assert.deepEqual([stats.seen, stats.rewritten, stats.kept], [1, 0, 1]);
});

test('other hosts, other statuses and the off switch are untouched (same Response object)', async () => {
  const stats = freshStats();
  const inner503 = fakeFetch(503, DRY);
  const other = M.withMarketMissStatus(inner503, { enabled: () => true, stats });
  const r1 = await other('https://api.numes.ai/api/v1/chat/completions', { method: 'POST' });
  assert.equal(r1.status, 503);
  const ok = M.withMarketMissStatus(fakeFetch(200, '{"ok":true}'), { enabled: () => true, stats });
  const r2 = await ok(SURPLUS, { method: 'POST' });
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), '{"ok":true}');
  const off = M.withMarketMissStatus(fakeFetch(503, DRY), { enabled: () => false, stats });
  const r3 = await off(SURPLUS, { method: 'POST' });
  assert.equal(r3.status, 503);
  assert.equal(await r3.text(), DRY);
  assert.deepEqual([stats.seen, stats.rewritten, stats.kept], [1, 0, 1]);
});

test('URL and Request inputs and the min-discount router path are recognised', async () => {
  const stats = freshStats();
  const f = M.withMarketMissStatus(fakeFetch(503, DRY), { enabled: () => true, stats });
  assert.equal((await f(new URL(SURPLUS))).status, 404);
  assert.equal((await f(new Request(SURPLUS, { method: 'POST', body: '{}' }))).status, 404);
  assert.equal((await f('https://api.surplusintelligence.ai/min80/v1/chat/completions')).status, 404);
  assert.equal(M.isSurplusUrl('https://evil.example/api.surplusintelligence.ai'), false);
  assert.equal(stats.rewritten, 3);
});

test('install is idempotent and exposes the stats', () => {
  const target = { fetch: fakeFetch(200, '') };
  assert.equal(M.installMarketMissStatus(target), true);
  assert.equal(typeof target.fetch.__vfMarketMissStatus, 'string');
  assert.equal(target.__vfSurplusMarketStatus, M.marketStatusStats);
  assert.equal(M.installMarketMissStatus(target), false);
  assert.equal(M.withMarketMissStatus(target.fetch), target.fetch);
});

test('hot order: OpenAI guard stays on top and keeps blocking, the dry market is still rewritten', async () => {
  const raw = fakeFetch(503, DRY);
  const stats = freshStats();
  const gstats = { blocked: 0, passed: 0, last: null };
  const chain = guard.wrap(M.withMarketMissStatus(raw, { enabled: () => true, stats }), gstats, () => true);
  assert.equal(typeof chain.__vfOpenAIImagesOnly, 'string');
  const blocked = await chain('https://api.openai.com/v1/chat/completions', { method: 'POST' });
  assert.equal(blocked.status, 403);
  assert.equal(gstats.blocked, 1);
  assert.equal(raw.calls.length, 0);
  const res = await chain(SURPLUS, { method: 'POST' });
  assert.equal(res.status, 404);
  assert.equal(stats.rewritten, 1);
});
