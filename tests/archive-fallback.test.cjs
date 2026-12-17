'use strict';
// Tests for node/archive-fallback.cjs (archive-fallback-v1, 2026-12-16).
const test = require('node:test');
const assert = require('node:assert');
const af = require('../node/archive-fallback.cjs');

class NoVideoFoundError extends Error { constructor(m) { super(m); this.name = 'NoVideoFoundError'; } }
const noVideo = (m = 'No suitable b-roll video found for segment (primary best=4, fallback best=4; ...)') => new NoVideoFoundError(m);

function native(search, extra = {}) {
  return { search, noVideo: () => NoVideoFoundError, knob: () => ({ enabled: true }), stats: af.newStats(), flush: () => {}, log: () => {}, ...extra };
}

test('YouTube finds a clip: archive never runs, archive switched off for that run', async () => {
  const calls = [];
  const n = native(async (a) => { calls.push(a.deps); return { videoUrl: 'yt' }; });
  const r = await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: { x: 1 } });
  assert.deepStrictEqual(r, { videoUrl: 'yt' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].experimentalDestockd, false);
  assert.strictEqual(calls[0].x, 1);
  assert.strictEqual(n.stats.tried, 0);
});

test('YouTube finds nothing, archive finds a clip: second run is archive-only and its pick is returned', async () => {
  const calls = [];
  const n = native(async (a) => {
    calls.push(a.deps);
    if (calls.length === 1) throw noVideo();
    return { videoUrl: 'https://clips.destockd.com/clips/f/shot_1.mp4', startSec: 0, endSec: 4 };
  });
  const r = await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: { chunkSearchTerms: { q: 1 }, keep: 2 } });
  assert.strictEqual(r.videoUrl, 'https://clips.destockd.com/clips/f/shot_1.mp4');
  const d = calls[1];
  assert.strictEqual(d.experimentalDestockd, true);
  assert.strictEqual(d.chunkSearchTerms, null);
  assert.strictEqual(d.brollFootageReuse, false);
  assert.strictEqual(d.footageSearchWarnings, null);
  assert.deepStrictEqual(await d.searchYoutube({ query: 'x' }), { items: [] });
  assert.deepStrictEqual(await d.searchYoutube({ queries: ['a', 'b'] }), { items: [], queries: ['a', 'b'] });
  assert.deepStrictEqual(await d.ytQueryFallback({}), { queries: [] });
  assert.strictEqual(d.keep, 2);
  assert.strictEqual(n.stats.tried, 1);
  assert.strictEqual(n.stats.found, 1);
  assert.strictEqual(n.stats.searches, 1);
  assert.strictEqual(n.stats.lastFound.segmentId, 's');
});

test('archive finds nothing too: the ORIGINAL error goes on to the normal fallback chain', async () => {
  const original = noVideo('No suitable b-roll video found for segment (primary best=3, fallback best=n/a; x)');
  let k = 0;
  const n = native(async () => { k += 1; throw k === 1 ? original : noVideo(); });
  await assert.rejects(af.createSearch(n)({ deps: {} }), (e) => e === original);
  assert.strictEqual(n.stats.empty, 1);
  assert.strictEqual(n.stats.found, 0);
});

test('other errors, the deadline case, candidate mode and the switch skip the archive', async () => {
  const boom = new Error('ClipVault 500');
  let k = 0;
  await assert.rejects(af.createSearch(native(async () => { k += 1; throw boom; }))({ deps: {} }), (e) => e === boom);
  assert.strictEqual(k, 1);
  k = 0;
  const late = noVideo('No suitable b-roll video found for segment (fast model: the b-roll sourcing deadline had passed before this segment searched)');
  await assert.rejects(af.createSearch(native(async () => { k += 1; throw late; }))({ deps: {} }), (e) => e === late);
  assert.strictEqual(k, 1);
  const seen = [];
  await af.createSearch(native(async (a) => { seen.push(a); return { ok: 1 }; }))({ candidateMode: true, deps: { y: 1 } });
  assert.strictEqual(seen[0].deps.experimentalDestockd, undefined);
  k = 0;
  const off = native(async () => { k += 1; throw noVideo(); }, { knob: () => ({ enabled: false }) });
  await assert.rejects(af.createSearch(off)({ deps: {} }));
  assert.strictEqual(k, 1);
});

test('a pause during the archive run keeps its meaning; a real archive error counts and returns the original', async () => {
  const pause = Object.assign(new Error('paused'), { pauseRun: true });
  let k = 0;
  const n = native(async () => { k += 1; throw k === 1 ? noVideo() : pause; });
  await assert.rejects(af.createSearch(n)({ deps: {} }), (e) => e === pause);
  const original = noVideo();
  k = 0;
  const m = native(async () => { k += 1; throw k === 1 ? original : new Error('Destockd search response changed'); });
  await assert.rejects(af.createSearch(m)({ deps: {} }), (e) => e === original);
  assert.strictEqual(m.stats.errors, 1);
  assert.match(m.stats.lastError, /response changed/);
});

test('renderer wrapper injects the search once and leaves an existing search alone', async () => {
  const got = [];
  const render = async (args) => { got.push(args.deps); return 'done'; };
  const n = native(async () => ({ videoUrl: 'yt' }));
  const w = af.wrapRenderer(render, n);
  assert.strictEqual(af.wrapRenderer(w, n), w);
  assert.strictEqual(await w({ segment: { id: 's' }, deps: { z: 1 } }), 'done');
  assert.strictEqual(n.stats.calls, 1);
  assert.strictEqual(typeof got[0].searchAndAnalyze, 'function');
  assert.strictEqual(got[0].z, 1);
  const own = async () => 1;
  await w({ deps: { searchAndAnalyze: own } });
  assert.strictEqual(got[1].searchAndAnalyze, own);
  const offW = af.wrapRenderer(render, { ...n, knob: () => ({ enabled: false }) });
  await offW({ deps: {} });
  assert.strictEqual(typeof got[2].searchAndAnalyze, 'function');   // still injected, passes straight through when off
});

test('lookup wrapper wraps only b_roll_video, updates the cache and is idempotent', async () => {
  const cache = new Map();
  const brollRender = async () => 'broll';
  const imageRender = async () => 'image';
  const lookup = async (type) => { const fn = type === 'b_roll_video' ? brollRender : imageRender; cache.set(type, fn); return fn; };
  const n = native(async () => ({}), { cache: () => cache });
  const wl = af.wrapLookup(lookup, n);
  assert.strictEqual(af.wrapLookup(wl, n), wl);
  const b = await wl('b_roll_video');
  assert.notStrictEqual(b, brollRender);
  assert.strictEqual(cache.get('b_roll_video'), b);
  assert.strictEqual(await wl('b_roll_image'), imageRender);
  const custom = async () => 'test';
  const passthrough = af.wrapLookup(async () => custom, n);
  assert.strictEqual(await passthrough('b_roll_video', { renderers: { b_roll_video: custom } }), custom);
});

test('hot install wraps the cached renderer once', () => {
  const cache = new Map([['b_roll_video', async () => 'x']]);
  const g = {};
  const before = globalThis.__vfArchiveFallback;
  try {
    assert.strictEqual(af.hotInstall(cache, async () => ({}), NoVideoFoundError), 'wrapped');
    assert.strictEqual(af.hotInstall(cache, async () => ({}), NoVideoFoundError), 'already wrapped');
    const first = cache.get('b_roll_video');
    assert.strictEqual(af.hotInstall(cache, async () => ({}), NoVideoFoundError, { rewrap: true }), 'rewrapped');
    assert.notStrictEqual(cache.get('b_roll_video'), first);
    assert.strictEqual(cache.get('b_roll_video').__vfOriginal, first.__vfOriginal);
    assert.strictEqual(af.hotInstall(new Map(), async () => ({}), NoVideoFoundError), 'b_roll_video renderer not resolved yet');
    assert.ok(globalThis.__vfArchiveFallback.stats);
  } finally {
    if (before === undefined) delete globalThis.__vfArchiveFallback; else globalThis.__vfArchiveFallback = before;
    void g;
  }
});

test('hourly buckets and knob defaults', () => {
  const s = af.newStats();
  const n = native(async () => { throw noVideo(); }, { stats: s });
  return af.createSearch(n)({ deps: {} }).catch(() => {
    const hours = Object.values(s.hours);
    assert.strictEqual(hours.length, 1);
    assert.strictEqual(hours[0].tried, 1);
    assert.strictEqual(hours[0].empty, 1);
    assert.deepStrictEqual(af.makeKnob('/nonexistent/vf-archive-fallback.json')(), { enabled: true, storyblocks: false, storyblocksTimeoutMs: 600000, storyblocksPauseMs: 1800000 });
  });
});

test('english-query deps reach the YouTube run, also with the archive switched off', async () => {
  const seen = [];
  const n = native(async (a) => { seen.push(a.deps); return { videoUrl: 'yt' }; }, { firstRunDeps: () => ({ ytQueryWriter: 'EN' }) });
  await af.createSearch(n)({ deps: { k: 1 } });
  assert.strictEqual(seen[0].ytQueryWriter, 'EN');
  assert.strictEqual(seen[0].experimentalDestockd, false);
  const off = native(async (a) => { seen.push(a.deps); return { videoUrl: 'yt' }; }, { firstRunDeps: () => ({ ytQueryWriter: 'EN' }), knob: () => ({ enabled: false }) });
  await af.createSearch(off)({ deps: { k: 1 } });
  assert.strictEqual(seen[1].ytQueryWriter, 'EN');
  assert.strictEqual(seen[1].experimentalDestockd, undefined);
});

// ---- archive-fallback-v2 (2026-12-17): Storyblocks after YouTube ----
function sbNative(search, storyblocks, extra = {}) {
  return native(search, { knob: () => ({ enabled: false, storyblocks: true }), storyblocks, ...extra });
}
const ctxDeps = (deps = {}) => ({ ...deps, [af.CTX]: { job: { id: 'j' }, slug: 'slug-1', youtubeError: null, storyblocksDone: false, archiveDone: false } });

test('v2: YouTube finds a clip: Storyblocks never runs', async () => {
  let sb = 0;
  const n = sbNative(async () => ({ videoUrl: 'yt' }), async () => { sb++; return { videoUrl: 'storyblocks://1' }; });
  const r = await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() });
  assert.strictEqual(r.videoUrl, 'yt');
  assert.strictEqual(sb, 0);
  assert.strictEqual(n.stats.storyblocks.tried, 0);
});

test('v2: YouTube finds nothing, Storyblocks pick is returned with the render context', async () => {
  const seen = [];
  const n = sbNative(async () => { throw noVideo(); }, async (args) => { seen.push(args); return { videoUrl: 'storyblocks://42', startSec: 0, endSec: 5 }; });
  const r = await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, videoBrief: 'b', footageTopic: 't', usedBrollUrls: ['u'], brollClaims: { c: 1 }, deps: ctxDeps({ keep: 1 }) });
  assert.strictEqual(r.videoUrl, 'storyblocks://42');
  assert.strictEqual(seen.length, 1);
  assert.deepStrictEqual(seen[0].job, { id: 'j' });
  assert.strictEqual(seen[0].slug, 'slug-1');
  assert.deepStrictEqual(seen[0].segment, { id: 's' });
  assert.strictEqual(seen[0].videoBrief, 'b');
  assert.strictEqual(seen[0].footageTopic, 't');
  assert.deepStrictEqual(seen[0].usedBrollUrls, ['u']);
  assert.deepStrictEqual(seen[0].brollClaims, { c: 1 });
  assert.strictEqual(seen[0].deps.keep, 1);
  assert.strictEqual(n.stats.storyblocks.tried, 1);
  assert.strictEqual(n.stats.storyblocks.found, 1);
  assert.strictEqual(n.stats.tried, 0);   // archive off
});

test('v2: Storyblocks finds nothing / fails: the ORIGINAL YouTube error goes on, archive stays off', async () => {
  const yt = noVideo('No suitable b-roll video found for segment (primary best=2)');
  const n1 = sbNative(async () => { throw yt; }, async () => null);
  await assert.rejects(af.createSearch(n1)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() }), (e) => e === yt);
  assert.strictEqual(n1.stats.storyblocks.empty, 1);
  const n2 = sbNative(async () => { throw yt; }, async () => { throw new Error('MCP tools/call failed'); });
  await assert.rejects(af.createSearch(n2)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() }), (e) => e === yt);
  assert.strictEqual(n2.stats.storyblocks.errors, 1);
  assert.match(n2.stats.storyblocks.lastError, /MCP tools\/call failed/);
});

test('v2: a limit error pauses Storyblocks; the next segment is skipped without a request', async () => {
  const yt = noVideo();
  let calls = 0;
  const n = sbNative(async () => { throw yt; }, async () => { calls++; throw Object.assign(new Error('Storyblocks limit reached: daily'), { code: 'daily_limit' }); });
  await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's1' }, deps: ctxDeps() }), (e) => e === yt);
  await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's2' }, deps: ctxDeps() }), (e) => e === yt);
  assert.strictEqual(calls, 1);
  assert.strictEqual(n.stats.storyblocks.limited, 1);
  assert.strictEqual(n.stats.storyblocks.skipped, 1);
  assert.ok(n.stats.storyblocks.pauseUntil > Date.now());
});

test('v2: status checks skip Storyblocks (not connected, cap reached, limit wait)', async () => {
  const yt = noVideo();
  for (const st of [{ connected: false }, { connected: true, downloads24h: 200, dailyCap: 200 }, { connected: true, waitingUntil: new Date(Date.now() + 60000).toISOString() }, { connected: true, needsReconnect: true }]) {
    let calls = 0;
    const n = sbNative(async () => { throw yt; }, async () => { calls++; return { videoUrl: 'storyblocks://1' }; }, { storyblocksStatus: () => st });
    await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() }), (e) => e === yt);
    assert.strictEqual(calls, 0, JSON.stringify(st));
    assert.strictEqual(n.stats.storyblocks.skipped, 1);
  }
  let ok = 0;
  const n = sbNative(async () => { throw yt; }, async () => { ok++; return { videoUrl: 'storyblocks://9' }; }, { storyblocksStatus: () => ({ connected: true, downloads24h: 3, dailyCap: 200 }) });
  assert.strictEqual((await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() })).videoUrl, 'storyblocks://9');
  assert.strictEqual(ok, 1);
});

test('v2: a slow Storyblocks step times out and pauses; the YouTube error goes on', async () => {
  const yt = noVideo();
  const keepAlive = setTimeout(() => {}, 1000);   // the module's timer is unref'd; keep this test's loop alive
  const n = native(async () => { throw yt; }, { knob: () => ({ enabled: false, storyblocks: true, storyblocksTimeoutMs: 30 }), storyblocks: () => new Promise(() => {}) });
  try { await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() }), (e) => e === yt);
  } finally { clearTimeout(keepAlive); }
  assert.strictEqual(n.stats.storyblocks.timeouts, 1);
  assert.ok(n.stats.storyblocks.pauseUntil > Date.now());
});

test('v2: stop errors from Storyblocks pass through', async () => {
  const stop = Object.assign(new Error('paused'), { pauseRun: true });
  const n = sbNative(async () => { throw noVideo(); }, async () => { throw stop; });
  await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() }), (e) => e === stop);
});

test('v2: same render searches again (Storyblocks clip unusable): no second YouTube search, no second Storyblocks try', async () => {
  let yt = 0, sb = 0;
  const err = noVideo();
  const n = sbNative(async () => { yt++; throw err; }, async () => { sb++; return { videoUrl: 'storyblocks://5' }; });
  const deps = ctxDeps();
  const search = af.createSearch(n);
  assert.strictEqual((await search({ jobId: 'j', segment: { id: 's' }, deps })).videoUrl, 'storyblocks://5');
  await assert.rejects(search({ jobId: 'j', segment: { id: 's' }, deps }), (e) => e === err);
  assert.strictEqual(yt, 1);
  assert.strictEqual(sb, 1);
});

test('v2: Storyblocks empty, archive on: archive runs after Storyblocks', async () => {
  const calls = [];
  const n = native(async (a) => { calls.push(a.deps); if (calls.length === 1) throw noVideo(); return { videoUrl: 'https://clips.destockd.com/x.mp4' }; },
    { knob: () => ({ enabled: true, storyblocks: true }), storyblocks: async () => null });
  const r = await af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps() });
  assert.strictEqual(r.videoUrl, 'https://clips.destockd.com/x.mp4');
  assert.strictEqual(calls[1].experimentalDestockd, true);
  assert.strictEqual(n.stats.storyblocks.empty, 1);
  assert.strictEqual(n.stats.found, 1);
});

test('v2: renderer wrapper hands over job/slug and turns the bundle Storyblocks-first share off only with the knob on', async () => {
  let got = null;
  const render = async (args) => { got = args; return 'ok'; };
  const on = af.wrapRenderer(render, native(async () => ({}), { knob: () => ({ enabled: false, storyblocks: true }), storyblocks: async () => null }));
  await on({ job: { id: 'j' }, slug: 's', deps: { a: 1 } });
  assert.strictEqual(got.deps[af.CTX].slug, 's');
  assert.deepStrictEqual(got.deps[af.CTX].job, { id: 'j' });
  assert.strictEqual(got.deps.wantsStoryblocks(), false);
  assert.strictEqual(got.deps.a, 1);
  const off = af.wrapRenderer(render, native(async () => ({}), { knob: () => ({ enabled: true, storyblocks: false }), storyblocks: async () => null }));
  await off({ job: { id: 'j' }, slug: 's', deps: {} });
  assert.strictEqual(got.deps.wantsStoryblocks, undefined);
  const noFn = af.wrapRenderer(render, native(async () => ({}), { knob: () => ({ enabled: true, storyblocks: true }) }));
  await noFn({ job: { id: 'j' }, slug: 's', deps: {} });
  assert.strictEqual(got.deps.wantsStoryblocks, undefined);
});

test('v2: both off: the search passes straight through (old behaviour)', async () => {
  const calls = [];
  const n = native(async (a) => { calls.push(a); throw noVideo(); }, { knob: () => ({ enabled: false, storyblocks: false }), storyblocks: async () => ({ videoUrl: 'x' }) });
  await assert.rejects(af.createSearch(n)({ jobId: 'j', segment: { id: 's' }, deps: ctxDeps({ z: 1 }) }));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].deps.experimentalDestockd, undefined);
  assert.strictEqual(n.stats.storyblocks.tried, 0);
});
