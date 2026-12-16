'use strict';
// Run with: node --test tests/home-image-share.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const S = require(process.env.VF_HOME_IMAGE_SHARE_MODULE || path.join(__dirname, '..', 'node', 'home-image-share.cjs'));

const byLaneOrder = (a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : a.seq - b.seq);
// A small Home queue: a scope map, a lane with waiters, and a drain that claims strictly in the lane's order,
// like the real one.
function world({ cap = 4 } = {}) {
  const scopes = new Map(); const state = { waiters: [] }; const claims = []; let seq = 0, nonce = 0;
  const w = { cap, gate: true, claimThrows: false, drains: 0, aborted: new Set(), poolOpen: true };
  const admission = { scopes, capacity: () => w.cap, getState: () => state,
    memoryGate: async request => { w.lastGate = request; return w.gate; },
    claim: (waiter, scope) => { if (w.claimThrows) throw new Error('claim failed'); const i = state.waiters.indexOf(waiter); if (i >= 0) state.waiters.splice(i, 1); claims.push({ waiter, scope }); } };
  const queue = { async drain() { w.drains++;
    while (scopes.size < w.cap) { const next = state.waiters.slice().sort(byLaneOrder)[0]; if (!next) break;
      const scope = { jobId: next.jobId, nonce: 'own-' + (++nonce), kind: next.homeKind === 'video-normalize-candidate' ? 'video-normalize' : next.homeKind, opKey: next.opKey };
      scopes.set(scope.nonce, scope); admission.claim(next, scope); } } };
  w.clock = 1000;
  w.add = (jobId, priority, opKey, homeKind = 'video-trim') => { const waiter = { jobId, priority, seq: ++seq, resourceKey: 'ffmpeg', opKey, homeKind, quality: '1080p', queuedAtMs: (w.clock += 10) }; state.waiters.push(waiter); return waiter; };
  w.finish = n => { const keys = [...scopes.keys()].slice(0, n); for (const k of keys) scopes.delete(k); };
  w.finishWhere = fn => { for (const [k, s] of [...scopes]) if (fn(s)) scopes.delete(k); };
  w.images = () => [...scopes.values()].filter(s => S.IMAGE_TYPES.has(s.opKey)).length;
  w.options = extra => ({ isAborted: waiter => w.aborted.has(waiter.jobId), canClaim: () => w.poolOpen, slots: () => w.slots ?? 2, newNonce: () => 'share-' + (++nonce), publishGlobal: false, ...extra });
  Object.assign(w, { scopes, state, claims, admission, queue });
  return w;
}

test('picture steps of a low-ranked video get the first free slots while the leader has more trims than slots', async () => {
  const w = world({ cap: 4 }); const api = S.attach(w.queue, w.admission, w.options());
  for (let i = 0; i < 20; i++) w.add('leader', '4|09|a', 'b_roll_video', 'video-trim');
  const cam1 = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const cam2 = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const cam3 = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  await w.queue.drain();
  assert.deepStrictEqual([w.scopes.size, w.images()], [4, 2], 'two picture steps and two leader trims');
  assert.ok(!w.state.waiters.includes(cam1) && !w.state.waiters.includes(cam2) && w.state.waiters.includes(cam3));
  // nothing free: nothing changes
  await w.queue.drain(); assert.deepStrictEqual([w.scopes.size, w.images()], [4, 2]);
  // a leader trim ends: the share is full, so the leader gets the slot
  const oneTrim = [...w.scopes.values()].find(x => x.opKey === 'b_roll_video'); w.finishWhere(s => s === oneTrim);
  assert.strictEqual(w.scopes.size, 3);
  await w.queue.drain(); assert.deepStrictEqual([w.scopes.size, w.images()], [4, 2]);
  assert.ok(w.state.waiters.includes(cam3));
  // a picture step ends: the next picture step takes its place
  const onePicture = [...w.scopes.values()].find(x => x.opKey === 'b_roll_image'); w.finishWhere(s => s === onePicture);
  assert.deepStrictEqual([w.scopes.size, w.images()], [3, 1]);
  await w.queue.drain(); assert.deepStrictEqual([w.scopes.size, w.images()], [4, 2]);
  assert.ok(!w.state.waiters.includes(cam3));
  assert.deepStrictEqual([api.stats.admitted, api.stats.cameraAdmitted, api.stats.errors], [3, 3, 0]);
});

test('without the share the same lane serves only the leader (what happened on 15.12.)', async () => {
  const w = world({ cap: 4 });
  for (let i = 0; i < 20; i++) w.add('leader', '4|09|a', 'b_roll_video');
  w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  await w.queue.drain();
  assert.deepStrictEqual([w.scopes.size, w.images()], [4, 0]);
});

test('picture steps the queue admits itself count toward the share', async () => {
  const w = world({ cap: 6 }); S.attach(w.queue, w.admission, w.options());
  w.scopes.set('x1', { jobId: 'leader', nonce: 'x1', kind: 'video-trim', opKey: 'b_roll_image' });
  w.scopes.set('x2', { jobId: 'leader', nonce: 'x2', kind: 'video-trim', opKey: 'composite_image' });
  const late = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  for (let i = 0; i < 9; i++) w.add('leader', '4|09|a', 'b_roll_video');
  await w.queue.drain();
  assert.ok(w.state.waiters.includes(late), 'two picture steps are already in work: the lane order applies');
  assert.strictEqual(w.scopes.size, 6);
});

test('inside the share the picture step that has waited longest goes first, whatever its video\'s rank', async () => {
  const w = world({ cap: 1 }); S.attach(w.queue, w.admission, w.options());
  const oldLowRank = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const newer = w.add('newVideo', '4|05|a', 'composite_image', 'video-normalize-candidate');
  const sameTimeA = w.add('a', '4|17|a', 'b_roll_image', 'video-normalize-candidate');
  const sameTimeB = w.add('b', '4|10|b', 'b_roll_image', 'video-normalize-candidate'); sameTimeB.queuedAtMs = sameTimeA.queuedAtMs;
  const noTime = w.add('c', '4|01|c', 'b_roll_image', 'video-normalize-candidate'); delete noTime.queuedAtMs;
  const order = [];
  for (let i = 0; i < 5; i++) { await w.queue.drain(); order.push(w.claims[w.claims.length - 1].waiter); w.finish(1); }
  assert.deepStrictEqual(order, [oldLowRank, newer, sameTimeA, sameTimeB, noTime]);
});

test('the step that finishes a segment goes before any camera move, however long those have waited', async () => {
  const w = world({ cap: 1 }); const api = S.attach(w.queue, w.admission, w.options());
  const oldCamera = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const olderCamera = w.add('late2', '4|19|z', 'b_roll_image', 'video-normalize-candidate'); olderCamera.queuedAtMs = 1;
  const credit2 = w.add('late', '4|19|z', 'b_roll_image', 'video-trim');
  const credit1 = w.add('other', '4|05|a', 'composite_image', 'video-trim'); credit1.queuedAtMs = credit2.queuedAtMs - 1;
  const order = [];
  for (let i = 0; i < 4; i++) { await w.queue.drain(); order.push(w.claims[w.claims.length - 1].waiter); w.finish(1); }
  assert.deepStrictEqual(order, [credit1, credit2, olderCamera, oldCamera]);
  assert.deepStrictEqual([api.stats.admitted, api.stats.cameraAdmitted], [4, 2]);
  // while the pool check holds second steps back, camera moves still go
  const w2 = world({ cap: 1 }); w2.poolOpen = false; S.attach(w2.queue, w2.admission, w2.options());
  const held = w2.add('late', '4|19|z', 'b_roll_image', 'video-trim'); const cam = w2.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  for (let i = 0; i < 6; i++) w2.add('leader', '4|09|a', 'b_roll_video');
  await w2.queue.drain(); assert.strictEqual(w2.claims[0].waiter, cam); assert.ok(w2.state.waiters.includes(held));
});

test('the scope looks like the queue\'s own: a camera step starts as a candidate, a trim-kind step does not', async () => {
  const w = world({ cap: 4 }); S.attach(w.queue, w.admission, w.options());
  const camera = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const credit = w.add('late', '4|19|z', 'b_roll_image', 'video-trim');
  await w.queue.drain();
  const cameraScope = w.claims.find(c => c.waiter === camera).scope; const creditScope = w.claims.find(c => c.waiter === credit).scope;
  assert.deepStrictEqual(cameraScope, { jobId: 'late', nonce: cameraScope.nonce, resourceKey: 'ffmpeg', kind: 'video-normalize', candidate: true, opKey: 'b_roll_image', quality: '1080p' });
  assert.deepStrictEqual(creditScope, { jobId: 'late', nonce: creditScope.nonce, resourceKey: 'ffmpeg', kind: 'video-trim', opKey: 'b_roll_image', quality: '1080p' });
  assert.deepStrictEqual(w.lastGate, { key: 'ffmpegHome', lane: 'ffmpeg', jobId: 'late', opKey: 'b_roll_image', quality: '1080p', active: 1, limit: 4 });
});

test('a step that needs a pool worker waits while the pool check says no; a camera step does not need it', async () => {
  const w = world({ cap: 4 }); w.poolOpen = false; const api = S.attach(w.queue, w.admission, w.options());
  w.queue.drain = (inner => async function () { return inner.apply(this); })(w.queue.drain);   // outer wrapper stays possible
  const credit = w.add('late', '4|19|z', 'b_roll_image', 'video-trim');
  const camera = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  for (let i = 0; i < 9; i++) w.add('leader', '4|09|a', 'b_roll_video');
  await w.queue.drain();
  assert.ok(!w.state.waiters.includes(camera) && w.state.waiters.includes(credit));
  assert.strictEqual(api.stats.admitted, 1);
});

test('other work is never taken by the share: video candidates and scenes stay in the lane order', async () => {
  const w = world({ cap: 2 }); const api = S.attach(w.queue, w.admission, w.options());
  const scene = w.add('late', '4|19|z', 'b_roll_video', 'video-normalize-candidate');
  const odd = [{ jobId: 'late', priority: '4|19|z', seq: 99, resourceKey: 'fflowComposition', opKey: 'b_roll_image', homeKind: 'video-trim' },
    { jobId: 'late', priority: '4|19|z', seq: 98, resourceKey: 'ffmpeg', opKey: 'b_roll_image', homeKind: 'native-recovery' },
    { jobId: 'late', priority: '4|19|z', seq: 97, resourceKey: 'ffmpeg', opKey: 'b_roll_image', homeKind: null }, null];
  for (const x of odd) assert.strictEqual(S.isImageStep(x), false);
  for (let i = 0; i < 5; i++) w.add('leader', '4|09|a', 'b_roll_video');
  await w.queue.drain();
  assert.ok(w.state.waiters.includes(scene)); assert.deepStrictEqual([api.stats.admitted, w.scopes.size], [0, 2]);
});

test('the RAM gate, a full queue, an aborted video and the capacity are respected', async () => {
  const w = world({ cap: 3 }); const api = S.attach(w.queue, w.admission, w.options());
  const cam = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  w.gate = { allowed: false }; await w.queue.drain();
  assert.deepStrictEqual([api.stats.gateRefused, api.stats.admitted], [1, 0], 'gate refused: the share claims nothing');
  assert.ok(!w.claims.some(c => String(c.scope.nonce).startsWith('share-')) && cam);   // the plain test drain has no gate and took it itself
  w.scopes.clear(); w.state.waiters.length = 0; w.claims.length = 0; w.gate = { allowed: true };
  const gone = w.add('stopped', '4|01|a', 'b_roll_image', 'video-normalize-candidate'); w.aborted.add('stopped');
  const ok = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  w.cap = 0; await w.queue.drain(); assert.strictEqual(w.scopes.size, 0, 'capacity 0 (Home not ready): nothing');
  w.cap = 1; await w.queue.drain();
  assert.strictEqual(w.claims[0].waiter, ok, 'the aborted video is skipped by the share');
  assert.strictEqual(w.scopes.size, 1); assert.ok(w.state.waiters.includes(gone));
});

test('a failing claim leaves no scope behind and the queue\'s own drain still runs', async () => {
  const w = world({ cap: 2 }); const api = S.attach(w.queue, w.admission, w.options());
  w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  w.claimThrows = true; const before = w.drains;
  await assert.rejects(() => w.queue.drain(), /claim failed/);     // the plain test drain fails on the same claim
  assert.deepStrictEqual([api.stats.errors, w.scopes.size >= 0, w.drains], [1, true, before + 1]);
  assert.match(api.stats.lastError, /claim failed/);
  assert.ok(![...w.scopes.keys()].some(k => k.startsWith('share-')), 'the share left no scope');
});

test('knob: slots 0-16, enabled false = off, anything else = default 6, read at most every 5 s', () => {
  let text = '{"slots": 3}', t = 0, reads = 0;
  const slots = S.createSlotsReader({ read: () => { reads++; if (text === null) throw new Error('ENOENT'); return text; }, now: () => t });
  assert.strictEqual(slots(), 3); text = '{"slots": 9}'; t = 4999; assert.strictEqual(slots(), 3); assert.strictEqual(reads, 1);
  t = 5000; assert.strictEqual(slots(), 9);
  for (const [raw, want] of [['{"slots": 0}', 0], ['{"enabled": false, "slots": 8}', 0], ['{"slots": 16}', 16], ['{"slots": 17}', 6], ['{"slots": -1}', 6], ['{"slots": 2.5}', 6], ['{"slots": "4"}', 6], ['not json', 6], [null, 6], ['{}', 6], ['null', 6]]) {
    text = raw; t += 5000; assert.strictEqual(slots(), want, String(raw)); }
  assert.strictEqual(S.DEFAULT_SLOTS, 6);
});

test('slots 0 switches it off while running; uninstall puts the drain back; a second attach changes nothing', async () => {
  const w = world({ cap: 2 }); const first = w.queue.drain; const api = S.attach(w.queue, w.admission, w.options());
  assert.strictEqual(S.attach(w.queue, w.admission, w.options()), api);
  w.slots = 0;
  w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  for (let i = 0; i < 5; i++) w.add('leader', '4|09|a', 'b_roll_video');
  await w.queue.drain(); assert.deepStrictEqual([w.images(), api.stats.fills], [0, 0]);
  assert.strictEqual(api.uninstall(), 'uninstalled'); assert.strictEqual(w.queue.drain, first);
  assert.throws(() => S.attach({}, w.admission), /queue\.drain/); assert.throws(() => S.attach(w.queue, { ...w.admission, scopes: [] }), /scopes/);
});

test('random lanes: never above capacity, never more than the share ahead of the lane order, nothing lost or claimed twice', async () => {
  let seed = 7; const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  for (let round = 0; round < 60; round++) {
    const cap = 1 + Math.floor(rnd() * 8); const w = world({ cap }); w.slots = Math.floor(rnd() * 5); const api = S.attach(w.queue, w.admission, w.options());
    const all = new Set();
    for (let step = 0; step < 80; step++) {
      const r = rnd();
      if (r < 0.55) { const image = rnd() < 0.4; all.add(w.add(rnd() < 0.5 ? 'leader' : 'late' + Math.floor(rnd() * 3), rnd() < 0.5 ? '4|09|a' : '4|1' + Math.floor(rnd() * 9) + '|z', image ? (rnd() < 0.8 ? 'b_roll_image' : 'composite_image') : 'b_roll_video', rnd() < 0.5 ? 'video-normalize-candidate' : 'video-trim')); }
      else if (r < 0.8) w.finish(1 + Math.floor(rnd() * 2));
      else { const viaShareBefore = api.stats.admitted; const imagesBefore = w.images(); await w.queue.drain();
        assert.ok(w.scopes.size <= cap, 'above capacity');
        if (api.stats.admitted > viaShareBefore) assert.ok(imagesBefore + (api.stats.admitted - viaShareBefore) <= Math.max(w.slots, imagesBefore), 'share exceeded'); }
    }
    const claimed = w.claims.map(c => c.waiter); assert.strictEqual(new Set(claimed).size, claimed.length, 'claimed twice');
    for (const waiter of all) assert.ok(claimed.includes(waiter) !== w.state.waiters.includes(waiter), 'a waiter is neither waiting nor claimed, or both');
    assert.strictEqual(api.stats.errors, 0);
  }
});

test('picture scopes parked in server recovery do not count toward the share', async () => {
  const items = new Map(); let t = 0;
  const w = world({ cap: 6 });
  const api = S.attach(w.queue, w.admission, w.options({ parked: S.createParkedReader(() => items, () => t) }));
  for (const n of ['p1', 'p2']) { const scope = { jobId: 'late', nonce: n, kind: 'video-trim', opKey: 'b_roll_image' }; w.scopes.set(n, scope); items.set('r' + n, { scope, controller: new AbortController() }); }
  const cam = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  const cam2 = w.add('late', '4|19|z', 'b_roll_image', 'video-normalize-candidate');
  for (let i = 0; i < 9; i++) w.add('leader', '4|09|a', 'b_roll_video');
  await w.queue.drain();
  assert.ok(!w.state.waiters.includes(cam) && !w.state.waiters.includes(cam2), 'two parked scopes do not fill the share of 2');
  assert.strictEqual(api.imageCount(), 2);
  // an aborted recovery item does not hide its scope; the reading is cached for 250 ms
  items.get('rp1').controller.abort(); t += 250;
  assert.strictEqual(api.imageCount(), 3);
  items.clear(); assert.strictEqual(api.imageCount(), 3, 'cached'); t += 250; assert.strictEqual(api.imageCount(), 4);
  const broken = S.createParkedReader(() => { throw new Error('x'); }, () => 0); assert.strictEqual(broken().size, 0);
});
