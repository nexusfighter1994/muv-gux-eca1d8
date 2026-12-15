'use strict';
// Run with: node --test tests/remote-admit.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const R = require(path.join(__dirname, '..', 'node', 'remote-admit.cjs'));
const H = require(path.join(__dirname, '..', 'node', 'real-headroom-gate.cjs'));

const refused = (reasonKey = 'app_budget') => ({ allowed: false, wait: { reasonKey, predictedSlotMb: 2096, pendingMb: 11000, availableMb: 23000, reserveMb: 2048 } });
const render = { lane: 'render', key: 'frameshift', jobId: 'j1' };
function make(extra = {}) {
  const w = { t: 1000000, free: 2, avail: 20000, cfg: { ...R.DEFAULTS } };
  const remote = R.createRemoteAdmit({ config: () => w.cfg, available: () => w.avail, homeFree: () => w.free, now: () => w.t, ...extra });
  return Object.assign(w, remote);
}

test('an animation render the gate refused for RAM passes while the Home PC has a free animation slot', () => {
  const w = make();
  assert.deepStrictEqual(w.decide(render, refused()), { allowed: true });
  assert.deepStrictEqual(w.decide(render, refused('live_headroom')), { allowed: true });
  assert.deepStrictEqual([w.stats.allowed, w.stats.refusedNoSlot, w.stats.refusedRam, w.granted.length], [2, 0, 0, 2]);
});

test('not more passes than free Home slots within the window; the window frees them again', () => {
  const w = make(); const r = refused();
  assert.strictEqual(w.decide(render, r).allowed, true); assert.strictEqual(w.decide(render, r).allowed, true);
  assert.strictEqual(w.decide(render, r), r, 'two free slots were just handed out');
  assert.strictEqual(w.stats.refusedNoSlot, 1);
  w.t += 30001; assert.strictEqual(w.decide(render, r).allowed, true);
  w.free = 0; w.t += 60000; assert.strictEqual(w.decide(render, r), r);
  w.free = 1; w.t -= 500000; assert.strictEqual(w.decide(render, r).allowed, true, 'a clock that went back does not block for good');
});

test('too little real RAM, the knob off, other lanes, other reasons and admitted requests stay with the gate', () => {
  const w = make(); const r = refused();
  w.avail = 6143; assert.strictEqual(w.decide(render, r), r); assert.strictEqual(w.stats.refusedRam, 1);
  w.avail = NaN; assert.strictEqual(w.decide(render, r), r); assert.strictEqual(w.stats.refusedRam, 2);
  w.avail = 6144; assert.strictEqual(w.decide(render, r).allowed, true);
  w.cfg = { ...R.DEFAULTS, enabled: false }; assert.strictEqual(w.decide(render, r), r);
  w.cfg = { ...R.DEFAULTS };
  for (const request of [{ lane: 'ffmpeg', key: 'frameshift' }, { lane: 'render', key: 'remotion' }, { lane: 'render' }, null, undefined])
    assert.strictEqual(w.decide(request, r), r, JSON.stringify(request));
  const pressure = { allowed: false, wait: { reasonKey: 'memory_pressure' } }; assert.strictEqual(w.decide(render, pressure), pressure);
  const noWait = { allowed: false }; assert.strictEqual(w.decide(render, noWait), noWait);
  for (const ok of [true, { allowed: true }, { allowed: undefined }, null, undefined]) assert.strictEqual(w.decide(render, ok), ok);
  assert.strictEqual(w.stats.allowed, 1);
});

test('a failing helper never breaks the gate: the gate\'s own answer is returned', () => {
  const r = refused();
  const a = make({ homeFree: () => { throw new Error('route gone'); } }); assert.strictEqual(a.decide(render, r), r); assert.strictEqual(a.stats.errors, 1);
  const b = make({ available: () => { throw new Error('no meminfo'); } }); assert.strictEqual(b.decide(render, r), r); assert.strictEqual(b.stats.errors, 1);
  const c = make({ config: () => { throw new Error('knob'); } }); assert.strictEqual(c.decide(render, r), r); assert.strictEqual(c.stats.errors, 1);
});

test('free Home slots come from the animation route and count only while the Home PC was just confirmed ready', () => {
  const now = () => 100000;
  const G = { __vfFrameshiftRoute: { stats: () => ({ limits: { slots: 6 }, homeInFlight: 4 }) }, __vfHomeCapabilities: { ready: true, checkedAt: 100000 - 19999 } };
  assert.strictEqual(R.homeFreeSlots(G, now), 2);
  G.__vfHomeCapabilities.checkedAt = 100000 - 20001; assert.strictEqual(R.homeFreeSlots(G, now), 0, 'stale readiness');
  G.__vfHomeCapabilities = { ready: false, checkedAt: 100000 }; assert.strictEqual(R.homeFreeSlots(G, now), 0);
  G.__vfHomeCapabilities = { ready: true, checkedAt: 100000 };
  G.__vfFrameshiftRoute = { stats: { limits: { slots: 3 }, homeInFlight: 9 } }; assert.strictEqual(R.homeFreeSlots(G, now), 0, 'never negative; stats may be a plain object');
  G.__vfFrameshiftRoute = { stats: () => { throw new Error('x'); } }; assert.strictEqual(R.homeFreeSlots(G, now), 0);
  assert.strictEqual(R.homeFreeSlots({}, now), 0);
});

test('knob: enabled, minFreeMb 1024-65536, windowMs 1000-600000; anything else = defaults; read at most once a second', () => {
  let text = '{"minFreeMb": 8000, "windowMs": 5000}', t = 0, reads = 0;
  const cfg = R.createConfigReader({ read: () => { reads++; if (text === null) throw new Error('ENOENT'); return text; }, now: () => t });
  assert.deepStrictEqual(cfg(), { enabled: true, minFreeMb: 8000, windowMs: 5000 });
  text = '{"enabled": false}'; t = 999; assert.strictEqual(cfg().enabled, true); assert.strictEqual(reads, 1);
  t = 1000; assert.deepStrictEqual(cfg(), { enabled: false, minFreeMb: 6144, windowMs: 30000 });
  for (const raw of ['{"minFreeMb": 100}', '{"minFreeMb": "x", "windowMs": 5}', 'null', 'not json', null, '[]', '{"enabled": 0}']) { text = raw; t += 1000; assert.deepStrictEqual(cfg(), { ...R.DEFAULTS }, String(raw)); }
  assert.strictEqual(R.memAvailableMb(() => 'MemTotal: 1 kB\nMemAvailable:    2097152 kB\n'), 2048);
  assert.strictEqual(R.memAvailableMb(() => { throw new Error('x'); }), 0);
});

test('attached to the real RAM gate: the gate decides first, the pre-admit only turns a RAM refusal of an animation', async () => {
  const saved = { route: globalThis.__vfFrameshiftRoute, caps: globalThis.__vfHomeCapabilities, admit: globalThis.__vfRemoteAdmit };
  try {
    let t = 5000000, avail = 20000;
    const native = async () => ({ allowed: false, wait: { reasonKey: 'app_budget', predictedSlotMb: 2096, pendingMb: 0, availableMb: 20000, reserveMb: 2048 } });
    const settings = () => ({ enabled: true, floorMb: 30000, recentMs: 60000, pendingShare: 0.25 });     // floor so high that the gate itself keeps every refusal
    globalThis.__vfFrameshiftRoute = { stats: () => ({ limits: { slots: 1 }, homeInFlight: 0 }) };
    globalThis.__vfHomeCapabilities = { ready: true, get checkedAt() { return t; } };
    const gate = H.createRealHeadroomGate(native, { available: () => avail, now: () => t, settings });
    assert.strictEqual(gate.remoteAdmit.installed, true); assert.strictEqual(globalThis.__vfRemoteAdmit, gate.remoteAdmit);
    assert.strictEqual(typeof gate.getDecide(), 'function');
    assert.deepStrictEqual(await gate({ lane: 'render', key: 'frameshift', jobId: 'a' }), { allowed: true });
    assert.strictEqual((await gate({ lane: 'render', key: 'frameshift', jobId: 'b' })).allowed, false, 'the one free Home slot was just handed out');
    assert.strictEqual((await gate({ lane: 'ffmpeg', key: 'ffmpeg', jobId: 'c' })).allowed, false, 'other lanes are untouched');
    assert.deepStrictEqual([gate.remoteAdmit.stats.allowed, gate.remoteAdmit.stats.refusedNoSlot, gate.headroomStats().kept], [1, 1, 3]);
    // a second attach changes nothing; uninstall gives the gate its own decision back; rollback does the same
    assert.strictEqual(R.attach(gate), gate.remoteAdmit);
    t += 60000; assert.strictEqual(gate.remoteAdmit.uninstall(), 'uninstalled');
    assert.strictEqual((await gate({ lane: 'render', key: 'frameshift', jobId: 'd' })).allowed, false);
    // switched off per gate and by the environment
    const plain = H.createRealHeadroomGate(native, { available: () => avail, now: () => t, settings, remoteAdmit: false });
    assert.strictEqual(plain.remoteAdmit, undefined);
    assert.strictEqual((await plain({ lane: 'render', key: 'frameshift', jobId: 'e' })).allowed, false);
    assert.throws(() => R.attach(() => {}), /setDecide/);
    assert.throws(() => R.attach(Object.assign(() => {}, { setDecide() {} })), /not reachable/);
  } finally { globalThis.__vfFrameshiftRoute = saved.route; globalThis.__vfHomeCapabilities = saved.caps; globalThis.__vfRemoteAdmit = saved.admit; }
});

test('the gate\'s own override still comes first and is not counted as a pre-admit', async () => {
  const saved = { route: globalThis.__vfFrameshiftRoute, caps: globalThis.__vfHomeCapabilities, admit: globalThis.__vfRemoteAdmit };
  try {
    const t = 7000000;
    globalThis.__vfFrameshiftRoute = { stats: () => ({ limits: { slots: 4 }, homeInFlight: 0 }) };
    globalThis.__vfHomeCapabilities = { ready: true, checkedAt: t };
    const native = () => ({ allowed: false, wait: { reasonKey: 'app_budget', predictedSlotMb: 2096, pendingMb: 0, availableMb: 30000, reserveMb: 2048 } });
    const gate = H.createRealHeadroomGate(native, { available: () => 30000, now: () => t, settings: () => ({ enabled: true, floorMb: 5120, recentMs: 60000, pendingShare: 0.25 }) });
    assert.deepStrictEqual(gate({ lane: 'render', key: 'frameshift', jobId: 'a' }), { allowed: true });
    assert.deepStrictEqual([gate.headroomStats().overrides, gate.remoteAdmit.stats.allowed], [1, 0]);
  } finally { globalThis.__vfFrameshiftRoute = saved.route; globalThis.__vfHomeCapabilities = saved.caps; globalThis.__vfRemoteAdmit = saved.admit; }
});
