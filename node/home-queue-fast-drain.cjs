'use strict';
// vf-custom:home-queue-fast-drain-v1 (2026-11-29)
// createHomeQueue().drain() in home-queue.mjs picked the next waiter with
//   state.waiters.filter(eligible).filter(claimable).sort(byPriorityThenSeq)[0]
// once per claimed scope. With 3,700 waiters in the ffmpeg lane (3,600 b-roll candidate normalizes) the sort
// comparator alone took 25.5 % of the API main thread (V8 CPU profile 29.11. 12:53Z; drain 28 % inclusive) and
// claimable() built two arrays per waiter, which fed the garbage collector. The API went unhealthy, the website did
// not load and Home got its work late.
// This drain selects the same waiter (lowest priority string, then lowest seq, first in lane order on ties) in ONE
// pass without sorting or per-waiter arrays; everything after the selection is the original code.
function createFastDrain({ scopes, capacity, getState, memoryGate, claim, candidate, eligible, claimable,
  candidateCap, canClaim, newNonce }) {
  for (const [name, fn] of Object.entries({ capacity, getState, memoryGate, claim, candidate, eligible, claimable, candidateCap, canClaim, newNonce }))
    if (typeof fn !== 'function') throw new TypeError(`home-queue fast drain: ${name} must be a function`);
  if (!(scopes instanceof Map)) throw new TypeError('home-queue fast drain: scopes must be a Map');
  const counters = { version: 'home-queue-fast-drain-v1', installedAt: new Date().toISOString(), drains: 0, passes: 0,
    scanned: 0, claimed: 0, gateRefused: 0, lastError: null };
  let draining = false;

  function pick(waiters) {
    const active = Array.from(scopes.values());
    let candidates = 0;
    for (const s of active) if (s.candidate) candidates++;
    const candidatesOpen = candidates < candidateCap();
    let best = null;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (!eligible(w)) continue;
      const isCandidate = candidate(w);
      if (isCandidate && !candidatesOpen) continue;
      if (best !== null) {
        const p = w.priority, q = best.priority;
        if (p > q || (p === q && !(w.seq < best.seq))) continue; // not ahead of the current best
        if (!(p < q) && p !== q) continue;                       // incomparable values: keep the earlier one
      }
      if (!canClaim(isCandidate ? { ...w, homeKind: 'video-normalize' } : w, active)) continue;
      best = w;
    }
    counters.scanned += waiters.length;
    return best;
  }

  async function drain() {
    if (draining) return;
    draining = true;
    counters.drains++;
    try {
      while (scopes.size < capacity()) {
        const state = getState();
        counters.passes++;
        const w = pick(state.waiters);
        if (!w) break;
        const allowed = await memoryGate({ key: 'ffmpegHome', lane: 'ffmpeg', jobId: w.jobId,
          opKey: w.opKey || null, quality: w.quality || null, active: scopes.size, limit: capacity() });
        if (!(allowed === true || allowed?.allowed === true)) { counters.gateRefused++; break; }
        if (!state.waiters.includes(w) || !eligible(w) || !claimable(w)) continue;
        if (scopes.size >= capacity()) break;
        const isCandidate = candidate(w);
        const scope = { jobId: w.jobId, nonce: newNonce(), resourceKey: w.resourceKey,
          kind: isCandidate ? 'video-normalize' : w.homeKind || 'composition',
          ...(isCandidate ? { candidate: true } : {}), opKey: w.opKey || null, quality: w.quality || null };
        scopes.set(scope.nonce, scope);
        try { claim(w, scope); counters.claimed++; } catch (e) { scopes.delete(scope.nonce); throw e; }
      }
    } catch (e) { counters.lastError = String(e?.message || e); throw e; }
    finally { draining = false; }
  }
  return { drain, pick, counters };
}

module.exports = { createFastDrain };
