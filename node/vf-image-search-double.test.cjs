'use strict';
const assert = require('node:assert/strict');
const { install } = require('./vf-image-search-double.cjs');

(async () => {
  const calls = [];
  const fakeTarget = {
    async fetch(url, init) {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  };

  const api = install({ target: fakeTarget, knobFile: '/nonexistent-knob.json', publishGlobal: false });
  assert.ok(api && api.active);

  // 1. Doubles POST /api/search/images count 7 -> 14
  await fakeTarget.fetch('http://127.0.0.1:8093/api/search/images', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Content-Length': '42' },
    body: JSON.stringify({ query: 'red supergiant star', count: 7, language: 'ja' }),
  });
  assert.equal(calls.length, 1);
  const parsed = JSON.parse(calls[0].init.body);
  assert.equal(parsed.count, 14);
  assert.equal(parsed.query, 'red supergiant star');
  assert.equal('Content-Length' in calls[0].init.headers, false);
  assert.equal(api.stats.doubled, 1);

  // 2. Clamps at maxCount=20 (e.g. count=15 -> 20)
  await fakeTarget.fetch('https://search.example.com/api/search/images', {
    method: 'POST',
    body: JSON.stringify({ query: 'nebula', count: 15 }),
  });
  assert.equal(JSON.parse(calls[1].init.body).count, 20);
  assert.equal(api.stats.doubled, 2);

  // 3. Leaves non-image-search POSTs & GETs untouched
  const origBody = JSON.stringify({ query: 'web search', count: 7 });
  await fakeTarget.fetch('http://127.0.0.1:8093/api/search/web', { method: 'POST', body: origBody });
  assert.equal(calls[2].init.body, origBody);
  await fakeTarget.fetch('http://127.0.0.1:8093/api/tasks/abc/status', { method: 'GET' });
  assert.equal(api.stats.passThrough, 2);

  // 4. Uninstall restores original fetch cleanly
  assert.equal(api.uninstall(), true);
  assert.equal(api.active, false);
  await fakeTarget.fetch('http://127.0.0.1:8093/api/search/images', {
    method: 'POST',
    body: JSON.stringify({ query: 'after uninstall', count: 7 }),
  });
  assert.equal(JSON.parse(calls[4].init.body).count, 7);

  console.log('vf-image-search-double tests: ALL 4 PASSED');
})();
