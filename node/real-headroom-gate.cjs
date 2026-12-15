'use strict';
// Native app_budget admits a slot only while baseline + the sum of learned PEAK estimates of every
// running slot fits the budget. Peaks never coincide and Home dispatches (160 MB each) barely use
// server RAM, so on 2026-11-05 00:00-05:00 UTC the ffmpeg lane and Home recoveries waited on
// app_budget while 18-29 GB were really free: Home scopes stayed held, 8,111 trims piled up.
// An app_budget refusal is admitted while real free RAM after this slot (minus slots admitted here
// recently) stays above the floor. pressure, live_headroom and render_fair_turn stay native.
// Off switch without restart: /data/runtime/vf-real-headroom.json {"enabled":false}.
const fs = require('node:fs');

const VERSION = 'real-headroom-v11';
// v11 (2026-12-09, owner: "Dann fixe das RAM Problem"): native live_headroom refused ffmpeg slots while 16-18 GB were
// really free and the server was half idle (load 21-25/16 cores): native pendingMb = full learned PEAK of every slot
// granted in the last 15 s (13.7 GB) minus a 2 GB reserve left no room for a 3 GB slot -> ffmpeg 8-13/18 with 5,900
// waiting. Runtime liveHeadroomLanes (array of lane names, default ['render'] when renderLiveHeadroom is true = v10)
// applies the same real-free/floor math (pending x pendingShare, recent grants, floorMb, hardFloorMb) to live_headroom
// refusals of those lanes. Floors unchanged.
const validLane = value => typeof value === 'string' && /^[a-zA-Z_]{2,32}$/.test(value);
// v2: many small ffmpeg admissions took every bit of headroom and starved the render lane (0/6,
// 2026-11-05 06:27). While a render refusal is recent, other lanes must leave room for that slot.
// v3: native pendingMb already holds the slots admitted here until they warm up (<= ~8 s), so
// subtracting pending AND the recent admissions counted them twice (11:07: 31 GB really free,
// server ffmpeg kept at 4/16). The larger of the two still covers slots whose RSS lags behind.
// v4: the recent window is a runtime setting (recentMs 5-60 s, default 20 s). Native pending holds a
// slot for its ~8 s warm-up; 20 s of grants still blocked siglip/search/render with 28 GB really
// free (2026-11-07). Tunable live via the settings file instead of an API restart.
// v5: native pending = full learned PEAK of every slot granted in the last 15 s. Short slots (SigLIP
// 2.1 GB, trims 3.4 GB, renders 4 GB) churn, so pending stayed ~25-31 GB while MemAvailable was
// 30 GB and memPsi 0 (2026-11-07 08:47Z: ffmpeg 6/16 with 140 queued). Runtime pendingShare
// (0.1-1, default 1 = v4) counts only that share of it; real free RAM and the floor still decide.
// v6 (2026-11-17): native live_headroom refused every render slot while 16-19 GB were really free and
// 13.9 GB 'pending' were only churned short slots. Runtime renderLiveHeadroom:true applies the same
// real-free/floor math to render live_headroom refusals.
// v7 (2026-11-21 09:30Z): Runtime renderHoldMs (5-180 s, default 15 s = v6) keeps the hold across the
// render retry gap.
const RENDER_HOLD_MS = 15000;
const validHold = value => Number.isFinite(value) && value >= 5000 && value <= 180000;
// v8 (2026-11-21 09:50Z): Runtime renderFloorMb (4096-65536, default = floorMb) is the floor for
// render slots only; other lanes keep floorMb.
const validFloor = value => Number.isFinite(value) && value >= 4096 && value <= 65536;
// v9 (2026-11-21 18:50Z): Runtime hardFloorMb (1024-32768, 0/absent = off): while real MemAvailable
// is below it, nothing new starts in any gated lane, also when the native budget says yes.
const validHard = value => Number.isFinite(value) && value >= 1024 && value <= 32768;
// v10 (2026-11-28):
//   1. Fixes recent[] zombie accumulator: with locked recentMs=60000 & pendingShare=0.25, fast tasks
//      accumulated ~18.6 GB of phantom dead slots in recent[] (95% false refusals despite 28 GB free).
//      - Brand-new grants (< 1000 ms) keep 100% weight to stop simultaneous burst OOMs.
//      - Within native pending window (1-15 s, matching index.mjs Xtt=15000), when live pendingMb
//        telemetry is active, recent reservations are bounded by live pendingMb so finished/failed
//        tasks release immediately instead of occupying phantom RAM for 60 s.
//      - Beyond 15 s (15 s..recentMs), remaining tail decays linearly from pendingShare down to 0
//        since surviving slots' RSS is already reflected in /proc/meminfo MemAvailable.
//   2. 0 MB pass-through: predictedSlotMb === 0 lanes (e.g. clipvault) pass immediately on app_budget
//      while real RAM stays >= hardFloorMb (never blocked by pending/recent/renderWait).
//   3. 250 ms TTL cache on /proc/meminfo reads via createMemAvailableReader().
//   4. Exposes setDecide()/rollback() hot-swap seam on wrapped gate for future zero-restart patches.
const FILE = '/data/runtime/vf-real-headroom.json';
const FLOOR_MB = 12288;
const RECENT_MS = 20000;
const MEMINFO_TTL_MS = 250;
const SAME_TICK_MS = 1000;
const NATIVE_PENDING_MS = 15000;
const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : NaN);
const validWindow = value => Number.isFinite(value) && value >= 5000 && value <= 60000;
const validShare = value => Number.isFinite(value) && value >= 0.1 && value <= 1;

function memAvailableMb(read = () => fs.readFileSync('/proc/meminfo', 'utf8')) {
  try { const m = /MemAvailable:\s+(\d+) kB/.exec(read()); return m ? Number(m[1]) / 1024 : NaN; } catch { return NaN; }
}

function createMemAvailableReader({ ttlMs = MEMINFO_TTL_MS, now = Date.now, read = () => fs.readFileSync('/proc/meminfo', 'utf8') } = {}) {
  let cachedAt = -Infinity;
  let cachedVal = NaN;
  return () => {
    const at = now();
    if (ttlMs > 0 && at - cachedAt >= 0 && at - cachedAt < ttlMs) return cachedVal;
    cachedAt = at;
    cachedVal = memAvailableMb(read);
    return cachedVal;
  };
}

function createSettingsReader({ file = FILE, now = Date.now, read = path => fs.readFileSync(path, 'utf8') } = {}) {
  let checked = -Infinity, value = { enabled: true, floorMb: FLOOR_MB, recentMs: RECENT_MS, pendingShare: 1, renderLiveHeadroom: false, renderHoldMs: RENDER_HOLD_MS };
  return () => {
    const at = now();
    if (at - checked < 1000) return value;
    checked = at;
    let raw = null;
    try { raw = JSON.parse(read(file)); } catch { raw = null; }
    const floor = Number(raw?.floorMb), window = Number(raw?.recentMs), share = Number(raw?.pendingShare), hold = Number(raw?.renderHoldMs), rfloor = Number(raw?.renderFloorMb), hard = Number(raw?.hardFloorMb);
    value = { enabled: raw?.enabled !== false,
      floorMb: validFloor(floor) ? floor : FLOOR_MB,
      recentMs: validWindow(window) ? window : RECENT_MS,
      pendingShare: validShare(share) ? share : 1, renderLiveHeadroom: raw?.renderLiveHeadroom === true,
      renderHoldMs: validHold(hold) ? hold : RENDER_HOLD_MS, ...(validFloor(rfloor) ? { renderFloorMb: rfloor } : {}),
      ...(validHard(hard) ? { hardFloorMb: hard } : {}),
      ...(Array.isArray(raw?.liveHeadroomLanes) && raw.liveHeadroomLanes.every(validLane) ? { liveHeadroomLanes: [...raw.liveHeadroomLanes] } : {}) };
    return value;
  };
}

function createRealHeadroomGate(original, { available, now = Date.now,
  settings = createSettingsReader(), recentMs = RECENT_MS, meminfoTtlMs = MEMINFO_TTL_MS, remoteAdmit = true } = {}) {
  if (typeof original !== 'function') throw new TypeError('original must be a function');
  if (original.__vfRealHeadroomVersion === VERSION) return original;
  if (original.__vfRealHeadroomVersion && typeof original.original === 'function') original = original.original;
  const readAvailable = typeof available === 'function' ? available : createMemAvailableReader({ ttlMs: meminfoTtlMs, now });
  const recent = [];
  let renderWait = null;
  let sawLivePending = false;
  let lastPending = null;
  const stats = { version: VERSION, overrides: 0, zeroMbOverrides: 0, kept: 0, overrideMb: 0, lastOverrideAt: null,
    lastFreeAfterMb: null, lastReservedMb: null, lastKey: null, renderReserved: 0 };

  const windowMs = current => (validWindow(Number(current?.recentMs)) ? Number(current.recentMs) : recentMs);

  function pruneRecent(at, ms) {
    while (recent.length && (at - recent[0].at >= ms || at < recent[0].at)) recent.shift();
  }

  function rawRecentMb(at, ms = recentMs) {
    pruneRecent(at, ms);
    return recent.reduce((sum, item) => sum + item.mb, 0);
  }

  function recentMb(at, ms = recentMs, { pending = null, share = 1 } = {}) {
    pruneRecent(at, ms);
    let sameTick = 0;
    let warmUp = 0;
    let tail = 0;
    const tailSpan = Math.max(1, ms - NATIVE_PENDING_MS);
    for (const item of recent) {
      const age = at - item.at;
      if (age < SAME_TICK_MS) {
        sameTick += item.mb;
      } else if (age < NATIVE_PENDING_MS) {
        warmUp += item.mb;
      } else {
        const frac = Math.max(0, 1 - (age - NATIVE_PENDING_MS) / tailSpan);
        tail += item.mb * share * frac;
      }
    }
    const warmEffective = (sawLivePending && pending !== null && Number.isFinite(pending))
      ? Math.min(warmUp, Math.max(0, pending))
      : warmUp;
    return sameTick + warmEffective + tail;
  }

  function decide(request, result) {
    const wait = result && typeof result === 'object' ? result.wait : null;
    if (result === true || result?.allowed !== false) {
      const cur = settings(), hard = Number(cur?.hardFloorMb);
      if (cur?.enabled !== false && validHard(hard)) {
        const real = num(readAvailable());
        if (Number.isFinite(real) && real < hard) {
          stats.hardKept = (stats.hardKept || 0) + 1;
          stats.lastHardAt = new Date(now()).toISOString();
          return { allowed: false, wait: { reasonKey: 'app_budget', laneKey: request?.lane ?? null, resourceKey: request?.key ?? null,
            estimateSource: 'vf-hard-floor', predictedSlotMb: 0, pendingMb: 0, availableMb: Math.round(real), reserveMb: hard } };
        }
      }
      return result;
    }
    const current = settings(), { enabled, floorMb } = current;
    // v11: lanes whose live_headroom refusals get the real-free math (v6-v10: only 'render' via renderLiveHeadroom)
    const liveLanes = Array.isArray(current?.liveHeadroomLanes) ? current.liveHeadroomLanes
      : (current?.renderLiveHeadroom === true ? ['render'] : []);
    const renderLive = wait?.reasonKey === 'live_headroom' && liveLanes.includes(request?.lane);
    if (wait?.reasonKey !== 'app_budget' && !renderLive) return result;
    if (!enabled) return result;
    const predicted = num(wait.predictedSlotMb), rawPending = num(wait.pendingMb), pending = Number.isFinite(rawPending) ? Math.max(0, rawPending) : 0;
    const nativeFree = num(wait.availableMb), realFree = num(readAvailable());
    if (!(predicted >= 0) || !Number.isFinite(nativeFree) || !Number.isFinite(realFree)) return result;
    if (pending > 0) sawLivePending = true;
    if (Number.isFinite(rawPending)) lastPending = pending;
    const at = now();
    const hard = Number(current?.hardFloorMb);

    // v10: 0 MB lanes (e.g. clipvault) consume 0 RAM — pass through immediately on app_budget
    // unless real MemAvailable is below hardFloorMb.
    if (predicted === 0 && wait?.reasonKey === 'app_budget') {
      if (validHard(hard) && realFree < hard) {
        stats.kept++;
        stats.hardKept = (stats.hardKept || 0) + 1;
        stats.lastHardAt = new Date(at).toISOString();
        return result;
      }
      stats.overrides++;
      stats.zeroMbOverrides++;
      stats.lastOverrideAt = new Date(at).toISOString();
      stats.lastKey = `${request?.lane}/${request?.key}`;
      return { allowed: true };
    }

    const render = request?.lane === 'render';
    const share = validShare(Number(current?.pendingShare)) ? Number(current.pendingShare) : 1;
    const effRecent = recentMb(at, windowMs(current), { pending: sawLivePending ? pending : null, share });
    const reserved = Math.max(pending * share, effRecent);
    const after = Math.min(nativeFree, realFree) - predicted - reserved;
    stats.lastFreeAfterMb = Math.round(after);
    stats.lastReservedMb = Math.round(reserved);
    const holdMs = validHold(Number(current?.renderHoldMs)) ? Number(current.renderHoldMs) : RENDER_HOLD_MS;
    const held = !render && renderWait && at - renderWait.at >= 0 && at - renderWait.at < holdMs ? renderWait.mb : 0;
    const floorFor = render && validFloor(Number(current?.renderFloorMb)) ? Number(current.renderFloorMb) : floorMb;
    const hardMin = validHard(hard) ? hard : 0;
    if ((validHard(hard) && realFree < hard) || after < Math.max(floorFor, hardMin, num(wait.reserveMb) || 0) + held) {
      stats.kept++;
      if (validHard(hard) && realFree < hard) {
        stats.hardKept = (stats.hardKept || 0) + 1;
        stats.lastHardAt = new Date(at).toISOString();
      }
      if (render) renderWait = { at, mb: predicted };
      else if (held) stats.renderReserved++;
      return result;
    }
    if (render) renderWait = null;
    if (predicted > 0) recent.push({ at, mb: predicted });
    stats.overrides++; stats.overrideMb += Math.round(predicted);
    if (renderLive) {
      if (render) stats.renderLiveOverrides = (stats.renderLiveOverrides || 0) + 1;
      else stats.liveOverrides = { ...(stats.liveOverrides || {}), [request?.lane]: ((stats.liveOverrides || {})[request?.lane] || 0) + 1 };
    }
    stats.lastOverrideAt = new Date(at).toISOString(); stats.lastKey = `${request?.lane}/${request?.key}`;
    return { allowed: true };
  }

  let activeDecide = decide;
  function wrapped(...args) {
    const result = Reflect.apply(original, this, args);
    if (result && typeof result.then === 'function') return Promise.resolve(result).then(value => activeDecide(args[0], value));
    return activeDecide(args[0], result);
  }
  wrapped.__vfRealHeadroomVersion = VERSION;
  wrapped.original = original;
  wrapped.setDecide = fn => { if (typeof fn !== 'function') throw new TypeError('fn must be a function'); activeDecide = fn; return true; };
  wrapped.rollback = () => { activeDecide = decide; return true; };
  wrapped.getDecide = () => activeDecide;
  // Inner wrappers (render fairness) keep their own observers reachable.
  for (const name of ['getStats', 'snapshot']) {
    if (typeof original[name] === 'function') wrapped[name] = (...a) => original[name](...a);
  }
  wrapped.headroomStats = () => {
    const current = settings();
    const at = now();
    const ms = windowMs(current);
    const share = validShare(Number(current?.pendingShare)) ? Number(current.pendingShare) : 1;
    return {
      ...stats,
      recentMb: Math.round(recentMb(at, ms, { pending: sawLivePending ? lastPending : null, share })),
      rawRecentMb: Math.round(rawRecentMb(at, ms)),
      settings: current,
    };
  };
  // remote-admit-v1 (2026-12-15): animation renders the gate refuses for RAM pass while the Home PC has a free
  // animation slot (remote-admit.cjs). Loaded here so it is there after every API start: it was a hot-only fix of
  // 11.12. and was lost with the restart of 12.12. The gate works without it. Off: VF_REMOTE_ADMIT=0, the knob
  // vf-remote-admit.json {"enabled": false}, or rollback().
  if (remoteAdmit !== false && process.env.VF_REMOTE_ADMIT !== '0') {
    try { require('./remote-admit.cjs').attach(wrapped, { baseDecide: decide, available: readAvailable, now }); }
    catch { /* module missing or failed: plain gate */ }
  }
  return wrapped;
}

module.exports = {
  createRealHeadroomGate,
  createSettingsReader,
  createMemAvailableReader,
  memAvailableMb,
  VERSION,
  FLOOR_MB,
  RECENT_MS,
  MEMINFO_TTL_MS,
};
