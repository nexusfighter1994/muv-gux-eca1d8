'use strict';
// home-image-share-v1 (2026-12-15, owner: "Was ist das Problem an dem ultrafetten Einbruch? Ist was kaputt? Fixe es",
// "Die img search spinnt! Fixe es!").
//
// The Home queue hands its slots out strictly by video priority (nearly finished videos first). While the leading
// video has more video trims waiting than Home has slots, nothing else gets one: on 15.12. from 19:50Z all 48-52 Home
// slots held trims of one video, 0 of 1,300-1,470 waiting candidate-class tasks ran, and 548 picture segments of five
// other videos stood for up to 3.3 hours with their picture already found, waiting only for the camera move
// (segments/min fell from 9-12 to 4.5). The camera move runs in the Home graphics worker, not in a trim worker, so
// it costs the leading video next to nothing.
// This gives the steps of picture segments (b_roll_image, composite_image) the first free Home slots until `slots`
// of them are in work, whatever the video's rank. Same claim code as the queue's own drain, same RAM gate, same
// pool check; the rest of the slots stay in priority order. home-black-lead.cjs does the same for its short probes.
// v2: inside the share the step that has waited longest goes first. In lane order the share served the better
// ranked videos again, and new videos kept arriving in front of the ones that had already waited 3.5 hours.
// v3: a picture segment needs two Home steps (camera move, then the credit render). The second step is a new
// waiter, so with plain oldest-first it stood behind 700 older camera steps and no segment got finished
// (v2, 21:08-21:14Z: 23 camera steps admitted, 0 second steps). A later step now goes before any camera step.
// v4 (16.12. 02:30Z): a picture scope that Home gave back and that now waits for a server ffmpeg slot (parked in
// server recovery, globalThis.__vfHomeRecoveryItems) does not use a Home worker; it no longer counts toward the
// share. With the server lane at ~34 min wait, 4 of the 10 shared slots sat parked and 451 picture steps waited.
// Knob /data/runtime/vf-home-image-share.json {"slots": 0-16} (default 6, 0 or {"enabled": false} = off), read
// every 5 s. Counters: globalThis.__vfHomeImageShare.stats. Off at runtime: globalThis.__vfHomeImageShare.uninstall().
const fs = require('node:fs');
const crypto = require('node:crypto');

const VERSION = 'home-image-share-v4';
const KNOB = '/data/runtime/vf-home-image-share.json';
const DEFAULT_SLOTS = 6;
const MAX_SLOTS = 16;
const IMAGE_TYPES = new Set(['b_roll_image', 'composite_image']);
const HOME_KINDS = new Set(['video-normalize-candidate', 'video-trim', 'video-normalize']);

function createSlotsReader({ file = KNOB, read = p => fs.readFileSync(p, 'utf8'), now = Date.now, fallback = DEFAULT_SLOTS } = {}) {
  let at = -Infinity, value = fallback;
  return () => {
    const t = now();
    if (t - at < 5000 && t >= at) return value;
    at = t; value = fallback;
    try {
      const raw = JSON.parse(read(file));
      if (raw && raw.enabled === false) value = 0;
      else if (raw && Number.isInteger(raw.slots) && raw.slots >= 0 && raw.slots <= MAX_SLOTS) value = raw.slots;
    } catch { /* no knob file or unreadable: default */ }
    return value;
  };
}

function isImageStep(w) {
  return !!w && w.resourceKey === 'ffmpeg' && HOME_KINDS.has(w.homeKind) && IMAGE_TYPES.has(w.opKey);
}

// queue: the Home queue object (its drain is wrapped). admission: the queue's own scope map, capacity, lane state,
// RAM gate and claim (queue.blackAdmission). canClaim: the queue's pool check for steps that need a pool worker.
// Nonces of Home scopes parked in a server recovery permit (same reading as home-pool-claim.cjs), cached 250 ms.
function createParkedReader(getItems = () => globalThis.__vfHomeRecoveryItems, now = Date.now) {
  let cached = { at: -Infinity, nonces: new Set() };
  return () => {
    const t = now();
    if (t - cached.at >= 250 || t < cached.at) {
      const nonces = new Set();
      try {
        const items = getItems();
        if (items instanceof Map) for (const item of items.values()) {
          if (item && item.scope && item.scope.nonce && !(item.controller && item.controller.signal && item.controller.signal.aborted)) nonces.add(item.scope.nonce);
        }
      } catch { /* no recovery map: nothing parked */ }
      cached = { at: t, nonces };
    }
    return cached.nonces;
  };
}

function attach(queue, admission, { isAborted = () => false, canClaim = () => true, slots = createSlotsReader(),
  newNonce = () => crypto.randomUUID(), now = Date.now, publishGlobal = true, parked = createParkedReader(undefined, now) } = {}) {
  const { scopes, capacity, getState, memoryGate, claim } = admission || {};
  for (const [name, fn] of Object.entries({ capacity, getState, memoryGate, claim, isAborted, canClaim, slots }))
    if (typeof fn !== 'function') throw new TypeError(`home-image-share: ${name} must be a function`);
  if (!(scopes instanceof Map)) throw new TypeError('home-image-share: scopes must be a Map');
  if (!queue || typeof queue.drain !== 'function') throw new TypeError('home-image-share: queue.drain must be a function');
  if (queue.drain.__vfHomeImageShare) return queue.drain.__vfHomeImageShare;

  const original = queue.drain;
  const stats = { version: VERSION, installedAt: new Date(now()).toISOString(), fills: 0, admitted: 0, cameraAdmitted: 0,
    gateRefused: 0, errors: 0, lastAt: null, lastError: null };
  let running = false, active = true;

  const imageCount = () => { const away = parked(); let n = 0; for (const s of scopes.values()) if (IMAGE_TYPES.has(s.opKey) && !away.has(s.nonce)) n++; return n; };
  const usable = w => isImageStep(w) && !isAborted(w);

  // First a step that finishes a segment whose camera move is done (any step that is not the camera move), then the
  // camera move that has waited longest; ties by the lower sequence number.
  const since = w => (Number.isFinite(w.queuedAtMs) ? w.queuedAtMs : Infinity);
  const stage = w => (w.homeKind === 'video-normalize-candidate' ? 1 : 0);
  const ahead = (a, b) => stage(a) !== stage(b) ? stage(a) < stage(b)
    : since(a) !== since(b) ? since(a) < since(b) : a.seq < b.seq;
  function pick(waiters) {
    let scopeList = null, best = null;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (!usable(w)) continue;
      if (best !== null && !ahead(w, best)) continue;
      if (w.homeKind !== 'video-normalize-candidate') {
        if (scopeList === null) scopeList = Array.from(scopes.values());
        if (!canClaim(w, scopeList)) continue;
      }
      best = w;
    }
    return best;
  }

  async function fill() {
    const want = slots();
    if (!active || !(want > 0)) return;
    stats.fills++;
    while (scopes.size < capacity() && imageCount() < want) {
      const state = getState();
      const w = pick(state.waiters);
      if (!w) break;
      const allowed = await memoryGate({ key: 'ffmpegHome', lane: 'ffmpeg', jobId: w.jobId,
        opKey: w.opKey || null, quality: w.quality || null, active: scopes.size, limit: capacity() });
      if (!(allowed === true || allowed?.allowed === true)) { stats.gateRefused++; break; }
      if (!state.waiters.includes(w) || !usable(w)) continue;
      if (scopes.size >= capacity() || imageCount() >= want) break;
      const candidate = w.homeKind === 'video-normalize-candidate';
      const scope = { jobId: w.jobId, nonce: newNonce(), resourceKey: w.resourceKey,
        kind: candidate ? 'video-normalize' : w.homeKind,
        ...(candidate ? { candidate: true } : {}), opKey: w.opKey || null, quality: w.quality || null };
      scopes.set(scope.nonce, scope);
      try { claim(w, scope); } catch (e) { scopes.delete(scope.nonce); throw e; }
      stats.admitted++; if (candidate) stats.cameraAdmitted++;
      stats.lastAt = new Date(now()).toISOString();
    }
  }

  async function drain(...args) {
    if (running) return original.apply(this, args);
    running = true;
    try { await fill(); }
    catch (e) { stats.errors++; stats.lastError = String((e && e.message) || e).slice(0, 300); }
    finally { running = false; }
    return original.apply(this, args);
  }

  const api = { version: VERSION, stats, slots, imageCount,
    uninstall() { active = false; if (queue.drain === drain) { queue.drain = original; return 'uninstalled'; } return 'switched off (another wrapper sits on top, left in place)'; } };
  Object.defineProperty(drain, '__vfHomeImageShare', { value: api });
  queue.drain = drain;
  if (publishGlobal) globalThis.__vfHomeImageShare = api;
  return api;
}

module.exports = { VERSION, KNOB, DEFAULT_SLOTS, MAX_SLOTS, IMAGE_TYPES, HOME_KINDS, createSlotsReader, createParkedReader, isImageStep, attach };
