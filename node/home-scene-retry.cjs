'use strict';
// home-scene-retry-v1 (2026-12-21, owner: "Wieso grad der einbruch?" ... "Hol alles raus").
//
// Problem: a scene detection that found the Home PC's 12 CPU slots taken went straight to a SERVER recovery permit (6
// at once, 25-90 s each on the saturated server). 19:10-19:30Z Home refused 375 scenes, 15-20 of them waited there for
// 20+ minutes, every waiting one took a dispatch slot away (48 -> 33) and Home ran 0-2 jobs while 700 trims waited
// (segments 15 -> 6 per minute).
//
// Fix: a refused scene still queues for its server permit, but keeps looking at Home meanwhile and takes whichever is
// free first. It waits with scope.sceneWait = true; home-dispatch-limit.cjs does not count such a scope as "Home got
// too much work". Same detection, same cuts: only where and when it runs changes.
// Off at runtime: globalThis.__vfHomeSceneRetry.enabled = false, or /data/runtime/vf-home-scene-retry.json
// {"enabled": false} (read every 5 s). Knobs there: maxParallel (retries at once), reserve (free CPU slots left alone).

const VERSION = 'home-scene-retry-v1';
const FULL = new Set(['home_cpu_full', 'home_graphics_full', 'home_unavailable_or_full']);
const DEFAULTS = { enabled: true, maxParallel: 6, reserve: 0, tickMs: 1500 };
const HOME_MAX_MS = 360000, NATIVE_RESERVE_MS = 120000, MIN_RETRY_MS = 135000;

// Scenes that lost the race for a slot come back as 'render' + HTTP 503 (the worker's lease was gone again).
function isFull(result) {
  return !!result && result.offloaded === false
    && (FULL.has(result.reason) || (result.reason === 'render' && result.httpStatus === 503));
}

function freeSlots(health, now, reserve) {
  if (!health || !health.ready || !(now - health.at <= 10000)) return 0;
  const cpu = Number(health.cpuCapacity) - Number(health.cpuBusy) - reserve;
  const graphics = Number(health.graphicsCapacity) - Number(health.graphicsBusy);
  const free = Math.min(cpu, graphics);
  return Number.isFinite(free) ? Math.max(0, free) : 0;
}

// deps: readHealth() -> {ready, at, cpuBusy, cpuCapacity, graphicsBusy, graphicsCapacity} | null; readKnob() -> object
function createSceneRetry({ readHealth, readKnob = () => null, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const state = { version: VERSION, enabled: true, waiting: 0, retrying: 0, retries: 0, homeWon: 0, serverWon: 0, refusedAgain: 0,
    expired: 0, errors: 0, lastError: null, waitedMs: 0, installedAt: new Date(now()).toISOString() };
  const queue = new Set(); // waiting scenes, oldest first
  const held = new Map(); // scope nonce -> server permit already granted
  let grantedFor = -1, granted = 0;
  const knob = () => { let k = null; try { k = readKnob(); } catch { /* defaults */ } return { ...DEFAULTS, ...(k && typeof k === 'object' ? k : {}) }; };

  // One Home status answers for as many scenes as it shows free slots, oldest first.
  function mayRetry(me, k) {
    if (state.retrying >= k.maxParallel) return false;
    const h = readHealth(), t = now(), free = freeSlots(h, t, k.reserve);
    if (free <= 0) return false;
    if (h.at !== grantedFor) { grantedFor = h.at; granted = 0; }
    if (granted >= free) return false;
    for (const other of queue) { if (other === me) break; if (!other.busy) return false; }
    granted += 1;
    return true;
  }

  // runRecovery(scope, fn, signal) is the queue's own: waits for one of the server permits, then runs fn.
  function reservePermit(runRecovery, scope, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    let grant, finish;
    const active = new Promise(r => { grant = r; });
    const work = new Promise(r => { finish = r; });
    const permit = { active: false, failed: null, fnResult: null };
    permit.done = runRecovery(scope, async () => { permit.active = true; grant(); await work; }, controller.signal)
      .catch(e => { permit.failed = e; grant(); })
      .finally(() => { if (signal) signal.removeEventListener('abort', onAbort); });
    permit.changed = active;
    permit.cancel = () => { controller.abort(new Error('Home took the scene')); finish(); };
    permit.run = async fn => { try { return await fn(); } finally { finish(); } };
    return permit;
  }

  function wrap(d) {
    if (d.__vfSceneRetry) return d;
    const homeCli = d.runCli, runRecovery = d.runRecovery;
    d.runCli = async function (r, signal) {
      let result = await homeCli.call(this, r, signal);
      const lease = d.getContext()?.leases?.get('ffmpeg'), scope = lease?.boosted;
      let k = knob();
      if (!state.enabled || !k.enabled || !isFull(result) || !scope || held.has(scope.nonce)) return result;
      const stored = globalThis.__vfHomeQueue?.getScope?.(scope) || scope;
      const me = { busy: false }, since = now();
      const permit = reservePermit((...a) => runRecovery.apply(d, a), scope, signal);
      queue.add(me); state.waiting += 1; stored.sceneWait = true;
      try {
        while (!permit.active && !permit.failed) {
          await Promise.race([permit.changed, sleep(k.tickMs)]);
          if (permit.active || permit.failed) break;
          if (signal?.aborted || !d.validScope(scope)) { permit.cancel(); return result; }
          k = knob();
          if (me.late || !state.enabled || !k.enabled) continue;
          const left = Number(r.deadlineTs) - now() - NATIVE_RESERVE_MS;
          if (!(left >= MIN_RETRY_MS)) { me.late = true; me.busy = true; state.expired += 1; continue; }
          if (!mayRetry(me, k)) continue;
          me.busy = true; state.retrying += 1; state.retries += 1;
          let again = null;
          try { again = await homeCli.call(this, { ...r, budgetMs: Math.min(HOME_MAX_MS, left) }, signal); }
          catch (e) { if (e?.name === 'AbortError' || signal?.aborted) { permit.cancel(); throw e; } state.errors += 1; state.lastError = String(e?.message || e).slice(0, 200); }
          finally { state.retrying -= 1; me.busy = false; }
          if (again && again.offloaded) { permit.cancel(); state.homeWon += 1; return again; }
          if (again && isFull(again)) state.refusedAgain += 1;
          else { me.late = true; me.busy = true; } // a real failure: leave it to the server like before
        }
        if (permit.active) { state.serverWon += 1; held.set(scope.nonce, permit); }
        return result; // the wrapper goes on to runRecovery, which uses the permit held here
      } finally { queue.delete(me); state.waiting -= 1; state.waitedMs += now() - since; delete stored.sceneWait; }
    };
    d.runRecovery = function (scope, fn, signal) {
      const permit = held.get(scope?.nonce);
      if (!permit) return runRecovery.call(d, scope, fn, signal);
      held.delete(scope.nonce);
      return permit.run(fn);
    };
    Object.defineProperty(d, '__vfSceneRetry', { value: { homeCli, runRecovery }, configurable: true });
    return d;
  }
  function unwrap(d) {
    const old = d.__vfSceneRetry;
    if (!old) return false;
    d.runCli = old.homeCli; d.runRecovery = old.runRecovery; delete d.__vfSceneRetry;
    return true;
  }
  return { state, wrap, unwrap, held };
}

// Home's own status, polled only while scenes wait (the 3 s probe in pc-boost-api.mjs keeps just the capacity).
function createHealthReader({ url = 'http://10.0.3.1:18191/health', tokenFile = '/data/runtime/pc-boost-token',
  isWaiting, fetchFn = globalThis.fetch, readFile = f => require('node:fs').readFileSync(f, 'utf8'), now = Date.now, everyMs = 1500 }) {
  let last = null, busy = false, askedAt = -Infinity;
  return () => {
    const t = now();
    if (!busy && t - askedAt >= everyMs && (!isWaiting || isWaiting())) {
      busy = true; askedAt = t;
      (async () => {
        try {
          const res = await fetchFn(url, { headers: { Authorization: 'Bearer ' + readFile(tokenFile).trim() }, signal: AbortSignal.timeout(5000) });
          const h = await res.json();
          last = { ready: h.ready !== false, at: now(), cpuBusy: h.cpuBusy, cpuCapacity: h.cpuCapacity, graphicsBusy: h.graphicsBusy, graphicsCapacity: h.graphicsCapacity };
        } catch { last = null; } finally { busy = false; }
      })();
    }
    return last;
  };
}

function createKnobReader({ file = '/data/runtime/vf-home-scene-retry.json', readFile = f => require('node:fs').readFileSync(f, 'utf8'), now = Date.now } = {}) {
  let at = -Infinity, value = null;
  return () => { const t = now(); if (t - at < 5000) return value; at = t; try { value = JSON.parse(readFile(file)); } catch { value = null; } return value; };
}

// One shared instance per process; home-scenes.mjs calls wrapDeps(d) at install, the hot tool does it on the live object.
function wrapDeps(d) {
  let inst = globalThis.__vfHomeSceneRetryInstance;
  if (!inst) {
    let ref = null;
    const readHealth = createHealthReader({ isWaiting: () => !!ref && ref.state.waiting > 0 });
    inst = ref = createSceneRetry({ readHealth, readKnob: createKnobReader() });
    globalThis.__vfHomeSceneRetryInstance = inst; globalThis.__vfHomeSceneRetry = inst.state;
  }
  return inst.wrap(d);
}

module.exports = { VERSION, isFull, freeSlots, createSceneRetry, createHealthReader, createKnobReader, wrapDeps };
