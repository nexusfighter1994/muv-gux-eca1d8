'use strict';
// Tests for node/storyblocks-args.cjs (storyblocks-args-v1, 2026-12-17).
const test = require('node:test');
const assert = require('node:assert');
const sa = require('../node/storyblocks-args.cjs');

const MCP = 'https://mcp.storyblocks.com/mcp';
const call = (args, name = 'search_videos', id = 7) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

function fakeTarget() {
  const seen = [];
  const target = { fetch: async (input, init) => { seen.push({ input, init }); return { ok: true }; } };
  return { target, seen };
}

test('valid content types are recognised, the bundle word "video" is not', () => {
  for (const v of ['footage', 'motionbackgrounds', 'templates', 'all', 'footage,motionbackgrounds', ' Footage ']) assert.strictEqual(sa.validContentType(v), true, v);
  for (const v of ['video', 'videos', '', 'footage,video', null, 3]) assert.strictEqual(sa.validContentType(v), false, String(v));
});

test('search_videos with content_type "video" becomes "footage", other arguments untouched', () => {
  const out = JSON.parse(sa.rewriteBody(call({ keywords: 'rocket launch', results_per_page: 20, content_type: 'video', orientation: 'horizontal' })));
  assert.strictEqual(out.params.arguments.content_type, 'footage');
  assert.strictEqual(out.params.arguments.keywords, 'rocket launch');
  assert.strictEqual(out.params.arguments.results_per_page, 20);
  assert.strictEqual(out.params.arguments.orientation, 'horizontal');
  assert.strictEqual(out.id, 7);
});

test('nothing changes: valid content_type, no content_type, other tools, other methods, broken JSON', () => {
  assert.strictEqual(sa.rewriteBody(call({ keywords: 'x', content_type: 'footage' })), null);
  assert.strictEqual(sa.rewriteBody(call({ keywords: 'x' })), null);
  assert.strictEqual(sa.rewriteBody(call({ contentClass: 'videos', stockItemId: 1, content_type: 'video' }, 'get_download_url')), null);
  assert.strictEqual(sa.rewriteBody(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })), null);
  assert.strictEqual(sa.rewriteBody('{"method":"tools/call","params":{"name":"search_videos"'), null);
});

test('batch arrays and byte bodies are handled', () => {
  const batch = JSON.stringify([JSON.parse(call({ keywords: 'a', content_type: 'video' }, 'search_videos', 1)), JSON.parse(call({ keywords: 'b' }, 'search_images', 2))]);
  const out = JSON.parse(sa.rewriteBody(batch));
  assert.strictEqual(out[0].params.arguments.content_type, 'footage');
  assert.strictEqual(out[1].params.arguments.content_type, undefined);
  const bytes = new TextEncoder().encode(call({ keywords: 'c', content_type: 'stock-video' }));
  assert.strictEqual(JSON.parse(sa.rewriteBody(bytes)).params.arguments.content_type, 'footage');
});

test('fetch wrapper rewrites only POSTs to mcp.storyblocks.com and drops content-length', async () => {
  const { target, seen } = fakeTarget();
  const api = sa.install({ target, knob: () => ({ enabled: true, contentType: 'footage' }), publishGlobal: true });
  await target.fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': '99' }, body: call({ keywords: 'x', content_type: 'video' }) });
  await target.fetch('https://api.example.com/v1/chat', { method: 'POST', body: call({ keywords: 'x', content_type: 'video' }) });
  await target.fetch(MCP, { method: 'GET' });
  assert.strictEqual(JSON.parse(seen[0].init.body).params.arguments.content_type, 'footage');
  assert.strictEqual(seen[0].init.headers['Content-Length'], undefined);
  assert.strictEqual(seen[0].init.headers['Content-Type'], 'application/json');
  assert.strictEqual(JSON.parse(seen[1].init.body).params.arguments.content_type, 'video');
  assert.strictEqual(seen[2].init.method, 'GET');
  assert.strictEqual(api.stats.rewritten, 1);
  assert.strictEqual(api.stats.storyblocksPosts, 1);
  assert.strictEqual(target.__vfStoryblocksArgs, api);
  api.uninstall();
  assert.strictEqual(target.__vfStoryblocksArgs, undefined);
});

test('knob off and an invalid knob value: off passes through, invalid falls back to footage', async () => {
  const { target, seen } = fakeTarget();
  let k = { enabled: false };
  const api = sa.install({ target, knob: () => k, publishGlobal: false });
  await target.fetch(MCP, { method: 'POST', body: call({ keywords: 'x', content_type: 'video' }) });
  k = { enabled: true, contentType: 'movies' };
  await target.fetch(MCP, { method: 'POST', body: call({ keywords: 'x', content_type: 'video' }) });
  assert.strictEqual(JSON.parse(seen[0].init.body).params.arguments.content_type, 'video');
  assert.strictEqual(JSON.parse(seen[1].init.body).params.arguments.content_type, 'footage');
  api.uninstall();
});

test('second install replaces the first and uninstall restores the original fetch', async () => {
  const { target } = fakeTarget();
  const orig = target.fetch;
  const a = sa.install({ target, knob: () => ({ enabled: true }) });
  const b = sa.install({ target, knob: () => ({ enabled: true }) });
  assert.strictEqual(a.active, false);
  assert.strictEqual(b.active, true);
  b.uninstall();
  assert.strictEqual(target.fetch, orig);
});
