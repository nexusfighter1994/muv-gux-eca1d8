'use strict';
// Run with: node tests/home-away-pod.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const N = path.join(__dirname, '..', 'node');
const M = require(path.join(N, 'home-away-pod.cjs'));
const ocrModule = require(path.join(N, 'home-ocr.cjs'));
const wait = ms => new Promise(r => setTimeout(r, ms));
const FB = reason => Object.assign(Error('Home requires native recovery: ' + reason), { code: 'VF_HOME_SIGLIP_FALLBACK' });
const PNG = Buffer.from('picture-bytes').toString('base64');

async function podServer(handler = {}) {
  const log = [], tasks = new Map(); let n = 0;
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', async () => {
      const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      log.push([req.method, req.url, raw.length]);
      if (req.headers.authorization !== 'Bearer ' + 'k'.repeat(32)) return send(401, {});
      if (req.url === '/health') return send(200, { status: 'ok', device: 'cuda', model_loaded: true, fake_mode: false, ...(handler.health || {}) });
      if (req.url === '/ocr') { const b = JSON.parse(raw); if (handler.ocr) return handler.ocr(b, send); return send(200, { model: 'rapidocr', results: b.images.map(i => ({ id: i.id, width: 10, height: 10, boxes: [], text_area_ratio: 0, error: null, got: i.data_base64 })) }); }
      if (req.url === '/embed') { const b = JSON.parse(raw), id = 'tsk_' + (++n); tasks.set(id, { b, polls: 0 }); return send(202, { task_id: id, status: 'queued' }); }
      const t = tasks.get(req.url.split('/')[2]); if (!t) return send(404, {}); if (req.method === 'DELETE') { t.deleted = true; return send(200, {}); }
      if (handler.hang || ++t.polls < 3) return send(200, { status: 'processing' });
      if (handler.fail) return send(200, { status: 'failed' });
      send(200, { status: 'completed', results: t.b.candidates.map((c, i) => ({ id: c.id, score: i / 10, error: null })) });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { log, tasks, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

async function world({ home, handler, knob = {}, podUp = true, homeSend = null, rankSend = null } = {}) {
  const pod = await podServer(handler), clock = { t: 1e6 }, now = () => clock.t, timers = [];
  const schedule = (fn, ms) => { const t = setInterval(fn, Math.min(ms, 20)); t.unref(); timers.push(t); return t; };
  const seen = { ocr: clock.t, rank: clock.t }; const scope = { jobId: 'j1', nonce: 'n1' }; const waiters = [{ resourceKey: 'siglip', homeKind: 'siglip-server' }, { resourceKey: 'siglip', homeKind: 'siglip-home' }];
  const calls = []; let drained = 0, recovery = false, hasScope = true, native = true;
  const client = { request: async (p, o) => { calls.push(p); return home ? home(p, o) : { from: 'home' }; }, __keep: 1 }; client.request.__vfcX = 7;
  const ocr = { contract: 'C', snapshot: () => ({ ready: true, capacity: 4, health: { ready: true, capacity: 4 }, checkedAt: seen.ocr }), tick() { this.ticked = (this.ticked || 0) + 1; } };
  const siglipHealth = { snapshot: () => ({ checkedAt: seen.rank }), getCapacity: () => now() - seen.rank < 120000 ? 12 : 0 };
  const podSiglip = { capacity: () => 0, rank: async () => null }, queue = { drain: () => { drained++; }, __vfAwayWaiters: () => waiters };
  const port = pod.port; const toLocal = (u, o) => fetch(String(u).replace('http://pod.test:8001', 'http://127.0.0.1:' + port), o);
  const backend = M.createBackend({ readKnob: () => knob, readPod: () => ({ enabled: podUp, host: 'pod.test' }), readKey: () => 'k'.repeat(32), fetcher: toLocal, now });
  const budget = M.simpleBudget();
  const sendOcr = ocrModule.createSender({ budget, fflow: null, readToken: () => 'x', getCapacity: () => 3, request: M.createOcrRequest({ backend, fetcher: toLocal }) });
  const { createHomeSiglipRankSender } = await import(require('node:url').pathToFileURL(path.join(N, 'home-siglip-transport.mjs')).href);
  await backend.probe();
  const { AsyncLocalStorage } = require('node:async_hooks'), own = new AsyncLocalStorage();
  let sender; const rankPod = (body, s) => own.run(s, () => (sender ||= createHomeSiglipRankSender({ getScope: () => own.getStore() || scope, budget, fflow: null, url: 'http://pod.test:8001/siglip',
    fetcher: (u, o) => String(u).startsWith('http://img/') ? Promise.resolve(new Response(Buffer.from('bytes of ' + u), { headers: { 'content-type': 'image/jpeg' } })) : M.createRankFetch({ backend, fetcher: toLocal, pollMs: 5 })(u, o),
    readConfig: () => ({ enabled: true, siglipEnabled: true, siglipConcurrency: 6 }), readToken: () => 'pod-key-in-header', readTransfer: () => ({ siglipMaxImageMb: 100 }) }))(body));
  const handle = M.install({ client, ocr, siglipHealth, podSiglip, queue, getScope: () => hasScope ? scope : null, isRecovery: () => recovery, isNative: () => native, backend, sendOcr, rankPod, sendHomeOcr: homeSend, sendHomeRank: rankSend, againMs: [5, 5, 5], now, schedule });
  return { pod, clock, seen, scope, waiters, calls, client, ocr, siglipHealth, podSiglip, queue, backend, handle, knob, set recovery(v) { recovery = v; }, set hasScope(v) { hasScope = v; }, set native(v) { native = v; }, drained: () => drained,
    async leave(ms = 25000) { clock.t += ms; for (let i = 0; i < 12; i++) { await backend.probe(); await wait(10); } }, close() { handle.uninstall(); timers.forEach(clearInterval); pod.close(); } };
}
const OCR = (n = 2) => ({ method: 'POST', body: { images: Array.from({ length: n }, (_, i) => ({ id: 'i' + i, data_base64: PNG })), recognize: true, max_side: 1600 }, timeoutMs: 5000 });
const EMBED = (n = 3) => ({ method: 'POST', body: { query: 'q', queries: ['a'], negative_queries: ['b'], negative_weight: .5, candidates: Array.from({ length: n }, (_, i) => ({ id: 'c' + i, image_url: 'http://img/' + i, metadata: { i } })) } });

test('Home present: nothing changes, the pod is never asked for work', async () => {
  const w = await world(); try {
    assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { from: 'home' });
    assert.strictEqual(w.ocr.snapshot().viaPod, undefined); assert.strictEqual(w.podSiglip.capacity(), 0); w.ocr.tick(); assert.strictEqual(w.ocr.ticked, 1);
    assert.ok(w.pod.log.every(x => x[1] === '/health')); assert.strictEqual(w.waiters[0].homeKind, 'siglip-server');
  } finally { w.close(); } });

test('Home away: OCR runs on the pod with the same pictures, waiting jobs are released', async () => {
  const w = await world({ home: () => { throw Error('must not be asked'); } }); try {
    await w.leave(); const r = await w.client.request('/ocr', OCR(3));
    assert.deepStrictEqual(r.results.map(x => [x.id, x.got]), [['i0', PNG], ['i1', PNG], ['i2', PNG]]); assert.strictEqual(w.calls.length, 0);
    const s = w.ocr.snapshot(); assert.deepStrictEqual([s.ready, s.capacity, s.health.capacity, s.health.contract, s.viaPod], [true, 8, 8, 'C', true]);
    w.ocr.tick(); assert.deepStrictEqual(w.waiters.map(x => [x.homeKind, x.__vfOcrCandidate]), [['siglip-home-candidate', true], ['siglip-home', undefined]]); assert.ok(w.drained() >= 1);
    assert.strictEqual(w.handle.status().ocr.pod, 1);
  } finally { w.close(); } });

test('Home away: ranking goes through /embed and comes back as a finished task', async () => {
  const w = await world({ home: () => { throw Error('must not be asked'); } }); try {
    await w.leave(); const t = await w.client.request('/embed', EMBED(3)); assert.match(t.task_id, /^vfpod-away-/);
    const r = await w.client.request('/embed/' + t.task_id); assert.strictEqual(r.status, 'completed'); assert.deepStrictEqual(r.results.map(x => x.score), [0, .1, .2]);
    const b = [...w.pod.tasks.values()][0].b; assert.deepStrictEqual([b.query, b.queries, b.negative_queries, b.negative_weight, b.text_mode], ['q', ['a'], ['b'], .5, undefined]);
    assert.strictEqual(Buffer.from(b.candidates[1].data_base64, 'base64').toString(), 'bytes of http://img/1'); assert.deepStrictEqual(b.candidates[1].metadata, { i: 1 });
    assert.strictEqual(w.podSiglip.capacity(), 0, 'Home window still open'); await w.leave(130000); assert.strictEqual(w.podSiglip.capacity(), 6);
  } finally { w.close(); } });

test('a call that hangs on the dead Home PC is repeated on the pod', async () => {
  const w = await world({ home: () => new Promise(() => {}) }); try {
    const p = w.client.request('/ocr', OCR()); await wait(60); assert.strictEqual(w.handle.status().ocr.moved, 0); await w.leave();
    const r = await p; assert.strictEqual(r.results.length, 2); assert.deepStrictEqual([w.handle.status().ocr.moved, w.handle.status().ocr.pod], [1, 1]);
  } finally { w.close(); } });

test('a Home transport error goes to the pod at once, a bad picture stays with the native path', async () => {
  let reason = 'Error: ECONNRESET: socket hang up'; const w = await world({ home: () => { throw FB(reason); } }); try {
    assert.strictEqual((await w.client.request('/ocr', OCR())).results.length, 2);
    reason = 'image HTTP 404'; await assert.rejects(w.client.request('/ocr', OCR()), e => e.code === 'VF_HOME_SIGLIP_FALLBACK' && /404/.test(e.message));
    reason = 'x'; const other = await world({ home: () => { throw TypeError('bug'); } }); await assert.rejects(other.client.request('/ocr', OCR()), TypeError); other.close();
  } finally { w.close(); } });

test('back home: the next call goes to the Home PC again', async () => {
  const w = await world(); try { await w.leave(); await w.client.request('/ocr', OCR()); w.seen.ocr = w.seen.rank = w.clock.t;
    assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); assert.strictEqual(w.ocr.snapshot().viaPod, undefined); assert.strictEqual(w.podSiglip.capacity(), 0);
  } finally { w.close(); } });

test('no usable pod: exactly the old behaviour', async () => {
  for (const options of [{ podUp: false }, { knob: { enabled: false } }, { handler: { health: { fake_mode: true } } }]) {
    const w = await world({ ...options, home: () => { throw FB('ECONNREFUSED'); } }); try { await w.leave();
      await assert.rejects(w.client.request('/ocr', OCR()), e => e.code === 'VF_HOME_SIGLIP_FALLBACK' && /ECONNREFUSED/.test(e.message)); assert.strictEqual(w.ocr.snapshot().viaPod, undefined); assert.strictEqual(w.podSiglip.capacity(), 0); assert.strictEqual(w.handle.status().ocr.pod, 0);
    } finally { w.close(); } }
  const cpu = await world({ handler: { health: { device: 'cpu' } } }); await cpu.leave(); assert.deepStrictEqual([cpu.handle.onPod('ocr'), cpu.handle.onPod('rank')], [true, false]); cpu.close(); });

test('pod errors end in the native recovery, never in a wrong result', async () => {
  for (const ocr of [(b, send) => send(500, {}), (b, send) => send(200, { model: 'rapidocr', results: [] }), (b, send) => send(200, { model: 'rapidocr', results: b.images.map(i => ({ id: i.id, error: 'OCR_FAILED' })) })]) {
    const w = await world({ handler: { ocr } }); await w.leave(); await assert.rejects(w.client.request('/ocr', OCR()), e => e.code === 'VF_HOME_SIGLIP_FALLBACK'); assert.strictEqual(w.handle.status().ocr.failed, 1); w.close(); }
  const f = await world({ handler: { fail: true } }); await f.leave(); await assert.rejects(f.client.request('/embed', EMBED()), e => e.code === 'VF_HOME_SIGLIP_FALLBACK'); f.close(); });

test('an aborted video stops its pod task and reports the abort', async () => {
  const w = await world({ handler: { hang: true } }); try { await w.leave(); const c = new AbortController(); w.scope.signal = c.signal; const p = w.client.request('/embed', EMBED()); await wait(80); c.abort(Error('stopped by user'));
    await assert.rejects(p, /stopped by user/); await wait(50); assert.strictEqual([...w.pod.tasks.values()][0].deleted, true); } finally { w.close(); } });

test('native calls (no Home scope, or recovery) go to the pod first and stay native without it', async () => {
  const w = await world(); try { await wait(30); w.recovery = true; assert.strictEqual((await w.client.request('/ocr', OCR())).model, 'rapidocr'); w.recovery = false; w.hasScope = false;
    const t = await w.client.request('/embed', EMBED()); assert.match(t.task_id, /^vfpod-away-/); assert.strictEqual((await w.client.request('/embed/' + t.task_id)).results.length, 3);
    assert.deepStrictEqual(w.handle.status().native, { ocr: 1, rank: 1, homeOcr: 0, homeRank: 0, homeFailed: 0 }); assert.deepStrictEqual(await w.client.request('/health', {}), { from: 'home' }); assert.deepStrictEqual(await w.client.request('/ocr', {}), { from: 'home' });
  } finally { w.close(); }
  for (const options of [{ podUp: false }, { handler: { ocr: (b, send) => send(500, {}) } }]) { const n = await world(options); await wait(30); n.recovery = true; assert.deepStrictEqual(await n.client.request('/ocr', OCR()), { from: 'home' }); assert.strictEqual(n.handle.status().native.ocr, 0); n.close(); } });

test('a job that already runs on the pod is left alone', async () => {
  const w = await world(); try { await w.leave(); w.hasScope = false; w.native = false; assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { from: 'home' });
    assert.ok(w.pod.log.every(x => x[1] === '/health')); } finally { w.close(); } });

test('no pod: native OCR goes to the Home PC, and stays native when Home fails or is away', async () => {
  let fail = false; const w = await world({ podUp: false, homeSend: async body => { if (fail) throw FB('OCR HTTP 429'); return { model: 'rapidocr', via: 'home-direct', n: body.images.length }; } }); try { await wait(30); w.recovery = true;
    assert.deepStrictEqual(await w.client.request('/ocr', OCR(3)), { model: 'rapidocr', via: 'home-direct', n: 3 }); fail = true; assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' });
    assert.deepStrictEqual([w.handle.status().native.homeOcr, w.handle.status().native.homeFailed], [1, 1]); fail = false; assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { from: 'home' });
    w.native = false; w.recovery = false; w.hasScope = false; assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); w.native = true; await w.leave(); assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); assert.strictEqual(w.handle.status().native.homeOcr, 1);
  } finally { w.close(); } });

test('no pod: a ranking in recovery goes to the Home PC instead of the server slot', async () => {
  let fail = false; const w = await world({ podUp: false, rankSend: async body => { if (fail) throw Error('HTTP 503'); return { status: 'completed', results: body.candidates.map(c => ({ id: c.id, score: 1 })) }; } }); try { await wait(30); w.recovery = true;
    const t = await w.client.request('/embed', EMBED(3)); assert.match(t.task_id, /^vfpod-away-/); assert.strictEqual((await w.client.request('/embed/' + t.task_id)).results.length, 3); assert.strictEqual(w.handle.status().native.homeRank, 1);
    fail = true; assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { from: 'home' }); assert.strictEqual(w.handle.status().native.homeFailed, 1); await w.leave(130000); fail = false; assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { from: 'home' });
  } finally { w.close(); } });

test('a busy Home PC is asked again before the call becomes a recovery', async () => {
  let n = 0, left = 2, reason = 'HTTP 503'; const w = await world({ podUp: false, home: () => { n++; if (left-- > 0) throw FB(reason); return { task_id: 't' }; } }); try { await wait(30);
    assert.deepStrictEqual(await w.client.request('/embed', EMBED()), { task_id: 't' }); assert.deepStrictEqual([n, w.handle.status().rank.again], [3, 1]);
    n = 0; left = 99; await assert.rejects(w.client.request('/embed', EMBED()), e => e.code === 'VF_HOME_SIGLIP_FALLBACK'); assert.strictEqual(n, 4);
    n = 0; reason = 'image HTTP 404'; await assert.rejects(w.client.request('/embed', EMBED()), /404/); assert.strictEqual(n, 1);
    n = 0; reason = 'HTTP 503'; const c = new AbortController(); w.scope.signal = c.signal; const p = w.client.request('/embed', EMBED()); c.abort(Error('video stopped')); await assert.rejects(p, /video stopped/); } finally { w.close(); } });

test('an aborted native call stays aborted', async () => {
  const w = await world({ handler: { hang: true } }); try { await wait(30); w.hasScope = false; const c = new AbortController(); const p = w.client.request('/embed', { ...EMBED(), signal: c.signal }); await wait(80); c.abort(Error('gone')); await assert.rejects(p, /gone/); assert.strictEqual(w.calls.length, 0); } finally { w.close(); } });

test('force knob = drill, and uninstall restores everything', async () => {
  const knob = {}; const w = await world({ knob }); const before = w.client.request; try { knob.force = true; w.clock.t += 3000; await w.backend.probe();
    assert.strictEqual((await w.client.request('/ocr', OCR())).results.length, 2); assert.strictEqual(w.podSiglip.capacity(), 6); knob.force = false; w.clock.t += 3000; w.seen.ocr = w.seen.rank = w.clock.t;
    assert.deepStrictEqual(await w.client.request('/ocr', OCR()), { from: 'home' }); w.handle.uninstall(); assert.notStrictEqual(w.client.request, before); } finally { w.close(); } });

test('assist: requests beyond the four Home places run on the pod, the first four stay Home', async () => {
  const open = []; const w = await world({ home: () => new Promise(resolve => open.push(() => resolve({ from: 'home' }))) }); try {
    await wait(30); const s = w.ocr.snapshot(); assert.deepStrictEqual([s.capacity, s.homeCapacity, s.health.capacity, s.assist, s.viaPod], [10, 4, 10, 6, undefined]);
    const first = [1, 2, 3, 4].map(() => w.client.request('/ocr', OCR())); const extra = await Promise.all([1, 2, 3].map(() => w.client.request('/ocr', OCR())));
    assert.ok(extra.every(r => r.model === 'rapidocr')); assert.deepStrictEqual([open.length, w.handle.status().ocr.assist, w.handle.status().homeBusy], [4, 3, 4]);
    open.forEach(f => f()); assert.deepStrictEqual(await Promise.all(first), Array(4).fill({ from: 'home' })); assert.strictEqual(w.handle.status().homeBusy, 0);
    const again = w.client.request('/ocr', OCR()); await wait(20); open.at(-1)(); assert.deepStrictEqual(await again, { from: 'home' }); assert.strictEqual(w.handle.status().ocr.assist, 3);
  } finally { w.close(); } });

test('assist: a pod error goes Home instead, ranking is never assisted, 0 switches it off', async () => {
  const open = []; const w = await world({ handler: { ocr: (b, send) => send(500, {}) }, home: () => new Promise(resolve => open.push(() => resolve({ from: 'home' }))) }); try {
    await wait(30); const all = [1, 2, 3, 4, 5].map(() => w.client.request('/ocr', OCR())); await wait(150); assert.strictEqual(open.length, 5); open.forEach(f => f());
    assert.deepStrictEqual(await Promise.all(all), Array(5).fill({ from: 'home' })); assert.deepStrictEqual([w.handle.status().ocr.assist, w.handle.status().homeBusy], [0, 0]);
    const ranks = [1, 2, 3, 4, 5, 6].map(() => w.client.request('/embed', EMBED())); await wait(50); open.forEach(f => f()); assert.deepStrictEqual(await Promise.all(ranks), Array(6).fill({ from: 'home' }));
  } finally { w.close(); }
  const off = await world({ knob: { assistSlots: 0 } }); await wait(30); assert.strictEqual(off.ocr.snapshot().capacity, 4); assert.strictEqual(off.ocr.snapshot().assist, undefined); off.close(); });

test('a Home call that throws at once does not keep a Home place', async () => {
  const w = await world({ home: () => { throw FB('image HTTP 404'); } }); try { for (let i = 0; i < 6; i++) await assert.rejects(w.client.request('/ocr', OCR())); assert.strictEqual(w.handle.status().homeBusy, 0); } finally { w.close(); } });

test('a connection the pod closed meanwhile is tried once more, not twice', async () => {
  const backend = { base: () => 'http://p:8001', headers: () => ({}), gpuReady: () => true }; let n = 0;
  const flaky = fails => async (u, o) => { n++; if (n <= fails) throw Object.assign(TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }); return new Response(JSON.stringify({ model: 'rapidocr', results: [] })); };
  assert.strictEqual((await M.createOcrRequest({ backend, fetcher: flaky(1) })('/ocr', {}, undefined)).model, 'rapidocr'); assert.strictEqual(n, 2);
  n = 0; await assert.rejects(M.createOcrRequest({ backend, fetcher: flaky(9) })('/ocr', {}, undefined), /fetch failed \(UND_ERR_SOCKET\)/); assert.strictEqual(n, 2);
  n = 0; const c = new AbortController(); c.abort(Error('x')); await assert.rejects(M.createOcrRequest({ backend, fetcher: flaky(9) })('/ocr', {}, c.signal)); assert.strictEqual(n, 1); });
