'use strict';
// openai-images-only-v1 (2026-12-17): the OpenAI API is used for images only.
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require(process.env.OIO_MODULE || '../node/openai-images-only.cjs');

const U = s => new URL(s);

test('rules: images and model reads pass, text/audio/responses and chatgpt.com are blocked, other hosts pass', () => {
  assert.equal(guard.allowed(U('https://api.openai.com/v1/images/generations'), 'POST'), true);
  assert.equal(guard.allowed(U('https://api.openai.com/v1/images/edits'), 'POST'), true);
  assert.equal(guard.allowed(U('https://api.openai.com/v1/models/gpt-image-2'), 'GET'), true);
  assert.equal(guard.allowed(U('https://api.openai.com/v1/models'), 'POST'), false);
  for (const p of ['/v1/chat/completions', '/v1/responses', '/v1/audio/speech', '/v1/audio/transcriptions', '/v1/embeddings', '/v1/moderations', '/v1'])
    assert.equal(guard.allowed(U('https://api.openai.com' + p), 'POST'), false, p);
  assert.equal(guard.allowed(U('https://chatgpt.com/backend-api/codex/responses'), 'POST'), false);
  assert.equal(guard.allowed(U('https://api.surplusintelligence.ai/v1/chat/completions'), 'POST'), true);
  assert.equal(guard.allowed(U('https://api.openlux.ai/v1/images/generations'), 'POST'), true);
});

test('a blocked call never reaches the real fetch and answers 403 JSON; an image call goes through', async () => {
  const seen = [], stats = { blocked: 0, passed: 0, last: null };
  const f = guard.wrap(async (input) => { seen.push(String(input)); return new Response('ok', { status: 200 }); }, stats, () => true);
  const r = await f('https://api.openai.com/v1/chat/completions', { method: 'POST', body: '{}' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'vf_openai_images_only');
  assert.deepEqual(seen, []);
  const ok = await f('https://api.openai.com/v1/images/generations', { method: 'POST' });
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, ['https://api.openai.com/v1/images/generations']);
  const req = await f(new Request('https://api.openai.com/v1/responses', { method: 'POST', body: '{}' }));
  assert.equal(req.status, 403);
  assert.equal(stats.blocked, 2); assert.equal(stats.passed, 1);
  assert.equal(stats.last.path, '/v1/responses');
});

test('knob off lets everything through; wrapping twice is a no-op', async () => {
  const seen = [], stats = { blocked: 0, passed: 0, last: null };
  const inner = async (input) => { seen.push(String(input)); return new Response('ok'); };
  const f = guard.wrap(inner, stats, () => false);
  await f('https://api.openai.com/v1/chat/completions', { method: 'POST' });
  assert.equal(seen.length, 1);
  assert.equal(guard.wrap(f, stats), f);
  assert.equal(guard.enabled(() => '{"enabled": false}'), false);
  assert.equal(guard.enabled(() => { throw Error('ENOENT'); }), true);
});

test('install on a global wraps fetch once, counts, and uninstall restores the original', async () => {
  const original = async () => new Response('net');
  const g = { fetch: original };
  const a = guard.install(g), b = guard.install(g);
  assert.equal(a, b);
  assert.notEqual(g.fetch, original);
  const r = await g.fetch('https://api.openai.com/v1/audio/speech', { method: 'POST' });
  assert.equal(r.status, g.__vfOpenAIImagesOnly && 403);
  assert.equal(g.__vfOpenAIImagesOnly.stats.blocked, 1);
  g.__vfOpenAIImagesOnly.uninstall();
  assert.equal(g.fetch, original);
});

test('knob is read only for OpenAI/ChatGPT hosts (2026-12-20)', async () => {
  let reads = 0;
  const stats = { blocked: 0, passed: 0, last: null };
  const inner = async () => new Response('ok');
  const f = guard.wrap(inner, stats, () => { reads += 1; return true; });
  await f('https://api.surplus.example/v1/chat/completions', { method: 'POST' });
  await f('http://127.0.0.1:8093/api/tasks/x/status');
  assert.equal(reads, 0);
  const r = await f('https://api.openai.com/v1/chat/completions', { method: 'POST' });
  assert.equal(r.status, 403);
  await f('https://chatgpt.com/backend-api/x');
  assert.equal(reads, 2);
});
