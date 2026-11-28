'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mod = require('../node/warm-probe-chrome.cjs');

test('constants match Patch 5A specification', () => {
  assert.equal(mod.VERSION, 'warm-probe-chrome-v2');
  assert.equal(mod.IDLE_MS, 600000);
  assert.equal(mod.MATCH_HOME.test('/data/tmp/sfx-probe-chrome-abc'), true);
  assert.equal(mod.MATCH_HOME.test('/data/tmp/contract-gate-chrome-abc'), true);
  assert.equal(mod.MATCH_HOME.test('/data/tmp/scene-probe-chrome-abc'), true);
  assert.equal(mod.MATCH_HOME.test('/data/tmp/other-chrome-abc'), false);
});

test('isPoolable matches sfx-probe, contract-gate, and scene-probe only', () => {
  for (const kind of ['sfx-probe', 'contract-gate', 'scene-probe']) {
    assert.equal(mod.isPoolable({
      headless: 'new',
      executablePath: '/usr/bin/chromium',
      env: { HOME: `/data/tmp/${kind}-chrome-123` },
    }), true);
  }
  assert.equal(mod.isPoolable({
    headless: 'new',
    executablePath: '/usr/bin/chromium',
    env: { HOME: '/data/tmp/random-chrome-123' },
  }), false);
  assert.equal(mod.isPoolable({
    headless: true,
    executablePath: '/usr/bin/chromium',
    env: { HOME: '/data/tmp/scene-probe-chrome-123' },
  }), false);
});

test('normalizeProbeOptions rewrites /usr/bin/chromium -> /usr/lib/chromium/chromium when present', () => {
  const orig = { executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] };
  const rewritten = mod.normalizeProbeOptions(orig, (p) => p === '/usr/lib/chromium/chromium');
  assert.equal(rewritten.executablePath, '/usr/lib/chromium/chromium');
  assert.notEqual(rewritten, orig);
  assert.equal(orig.executablePath, '/usr/bin/chromium');

  const fallback = mod.normalizeProbeOptions(orig, () => false);
  assert.equal(fallback, orig);

  const custom = { executablePath: '/opt/custom/chrome' };
  assert.equal(mod.normalizeProbeOptions(custom, () => true), custom);
});

test('install shares warm browser across sfx-probe, contract-gate, and scene-probe and rewrites path', async () => {
  const launched = [];
  let ctxCount = 0;
  class FakePuppeteer {
    async launch(options) {
      launched.push(options);
      return {
        connected: true,
        once() {},
        async createBrowserContext() {
          ctxCount++;
          return {
            async newPage() { return { id: ctxCount }; },
            async close() {},
          };
        },
        async close() { this.connected = false; },
      };
    }
  }
  const fakePup = { default: new FakePuppeteer() };
  const handle = mod.install(undefined, {
    puppeteer: fakePup,
    existsSync: (p) => p === '/usr/lib/chromium/chromium',
    idleMs: 5000,
  });

  try {
    const args = ['--no-sandbox', '--disable-gpu'];
    for (const kind of ['sfx-probe', 'contract-gate', 'scene-probe']) {
      const b = await fakePup.default.launch({
        headless: 'new',
        executablePath: '/usr/bin/chromium',
        env: { HOME: `/tmp/${kind}-chrome-x` },
        args,
      });
      const p = await b.newPage();
      assert.ok(p.id >= 1);
      await b.close();
    }
    assert.equal(launched.length, 1, 'all 3 probe types should reuse 1 warm browser');
    assert.equal(launched[0].executablePath, '/usr/lib/chromium/chromium');
    assert.equal(handle.stats.hits, 3);
    assert.equal(handle.stats.launches, 1);
    assert.equal(handle.stats.rewrittenPaths, 3);
    assert.equal(handle.stats.activeLeases, 0);

    // Non-poolable call passes through untouched
    await fakePup.default.launch({
      headless: 'new',
      executablePath: '/usr/bin/chromium',
      env: { HOME: '/tmp/not-a-probe' },
      args,
    });
    assert.equal(launched.length, 2);
    assert.equal(launched[1].executablePath, '/usr/bin/chromium');
  } finally {
    handle.uninstall();
  }
});
