'use strict';
// lane-release-v1 (2026-12-15, owner: "finde das verdammte leck" / "fixe es das der nicht mehr ewig weiterwächst").
//
// The API heap grew ~110 MB/h (721 MB -> 3378 MB in 24 h, full GC pauses 14-20 -> 53 s/h). The biggest part was the
// contact-sheet images of the AI clip checks (+1.49 GB in 24 h), kept alive after their call had finished.
// The chain: the scheduler (umc) gives every lane task a lease; the lease's checkAbort closure lives in the same
// scheduler context as the task callback. The lease sits in the lane AsyncLocalStorage store, and every promise
// or timer created inside the task inherits that store. One such object that outlives the task keeps the store ->
// lease -> checkAbort -> scheduler context -> task callback -> the task's data alive for good.
// Rebuilt in a throwaway process: 40 of 40 images stayed alive; with this forwarder 0 of 40.
//
// The scheduler gets a thin forwarder instead of the callback. When the task settles the forwarder lets go of the
// callback, so whatever still holds the store only keeps the small forwarder. Lanes llm and vision only (their
// callbacks carry the images); other lanes keep their callback unchanged.
// Off at runtime: globalThis.__vfLaneRelease.enabled = false (new tasks only).
const VERSION = 1;
const LANES = new Set(['llm', 'vision']);
const SAMPLE_MAX = 5000;

// A hot-installed copy (15.12., other shape) may own the global in a running process: only reuse our own shape.
const prior = globalThis.__vfLaneRelease;
const state = prior && prior.version === VERSION && Array.isArray(prior.sample) ? prior : globalThis.__vfLaneRelease = {
  version: VERSION, enabled: true,
  stats: { wrapped: 0, released: 0, notPromise: 0, errors: 0, n: 0, sampleEvery: 10 },
  sample: [],
  // finished sampled tasks older than minAgeMs: is the callback still alive (should not), is the forwarder (the
  // chain that used to keep the callback)?
  read(minAgeMs = 600000) {
    const now = Date.now(), old = {};
    for (const s of this.sample) {
      if (!s.t1 || now - s.t1 < minAgeMs) continue;
      const o = old[s.lane] || (old[s.lane] = { finished: 0, realAlive: 0, thinAlive: 0 });
      o.finished += 1; if (s.real.deref()) o.realAlive += 1; if (s.thin.deref()) o.thinAlive += 1;
    }
    return JSON.stringify({ version: this.version, enabled: this.enabled, ...this.stats, samples: this.sample.length, old });
  },
};

// Returns null when the callback is passed on unchanged, else { thin, release }.
function forward(lane, callback) {
  if (state.enabled === false || typeof callback !== 'function' || !LANES.has(lane)) return null;
  const S = state.stats;
  let real = callback;
  const src = Function.prototype.toString.call(callback);
  const thin = function (...args) {
    const f = real;
    if (f === null) throw new Error('lane callback already released');
    return Reflect.apply(f, this, args);
  };
  try {
    // the scheduler looks at length (r.length===0) and pattern matchers at the source text
    Object.defineProperty(thin, 'length', { value: callback.length });
    Object.defineProperty(thin, 'name', { value: callback.name });
    thin.toString = () => src;
    for (const key of Object.keys(callback)) {
      const v = callback[key];
      if (v === null || (typeof v !== 'object' && typeof v !== 'function')) thin[key] = v;
    }
  } catch { S.errors += 1; }
  S.wrapped += 1;
  let sample = null;
  if ((++S.n % S.sampleEvery) === 0) {
    if (state.sample.length >= SAMPLE_MAX) state.sample.splice(0, SAMPLE_MAX / 5);
    state.sample.push(sample = { real: new WeakRef(callback), thin: new WeakRef(thin), lane, t0: Date.now(), t1: 0 });
  }
  const release = () => {
    if (real === null) return;
    real = null; S.released += 1;
    if (sample) sample.t1 = Date.now();
  };
  return { thin, release };
}

// Lets go of the callback once the scheduler's result settles (or at once for a plain value).
function settle(result, release) {
  if (result && typeof result.then === 'function') result.then(release, release);
  else { state.stats.notPromise += 1; release(); }
  return result;
}

module.exports = { VERSION, LANES, state, forward, settle };
