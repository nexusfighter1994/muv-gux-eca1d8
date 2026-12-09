'use strict';
// Key-region analysis speed-up (2026-12-02, owner: "schau das du die nacht wieder auf die segmentzahlen von gestern
// kommst"). The bundle's enclosed-key-region scan (MVn) runs on the API main thread after every Replicate background
// removal: 3 calls per transparent asset (quality check, mask, re-check of the cleaned file), 0.1-2.3 s each on
// 1-2 MP images. Profile 21:02Z: 38 % of the main thread + 23 % GC, /api/health 6.9 s.
// Same results, bit for bit (equivalence test on real assets): same pixel order, same float sums; differences:
//  - no per-pixel neighbour array (inline checks in the original order: left, right, up, down)
//  - squared integer distance instead of Math.hypot; exactly on a threshold (s2 === T*T, e.g. 8,44,95 at 105)
//    Math.hypot decides as before (it rounds 1 ulp above there); exhaustively tested for both thresholds
//  - scratch arrays (candidate, visited, queue) reused between calls (the returned mask is always fresh)
//  - the mask-less call inside the quality check is computed with its mask and handed to the immediately following
//    mask call on the same pixel buffer (same synchronous run; cleared at the next microtask)
// Anything unusual (non-integer key, empty image, < 4 channels) goes to the original function.
const VERSION = 'key-regions-fast-v1';

// Math.hypot(dr, dg, db) <= T for integer channel differences, without hypot except exactly on the threshold.
function within(dr, dg, db, T, T2) {
  const s2 = dr * dr + dg * dg + db * db;
  return s2 < T2 || (s2 === T2 && Math.hypot(dr, dg, db) <= T);
}

// consts: {lae, xW, RVn, SKa, kKa, TKa} or a function returning them. The bundle assigns them in a lazy module
// initializer, so the installed hook passes a getter; it is read at the first call and must equal EXPECTED,
// otherwise every call goes to the original.
const EXPECTED = Object.freeze({ lae: 16, xW: 240, RVn: 28, SKa: 105, kKa: 180, TKa: 48 });

function createFastKeyRegions({ original, CKa, consts }) {
  if (typeof original !== 'function' || typeof CKa !== 'function' || !consts) throw new Error('key-regions-fast: missing original/CKa/consts');
  if (original.__vfKeyRegionsFast) return original;
  let lae, xW, RVn, SKa, kKa, TKa, R2, S2, constState = 'unread';
  const stats = { calls: 0, fast: 0, fallback: 0, memoHits: 0, ms: 0, maxMs: 0, errors: 0, since: new Date().toISOString() };
  function readConsts() {
    let c = null;
    try { c = typeof consts === 'function' ? consts() : consts; } catch { c = null; }
    if (!c) return false;
    for (const k of Object.keys(EXPECTED)) if (c[k] !== EXPECTED[k]) { constState = 'mismatch:' + k + '=' + c[k]; stats.constState = constState; return false; }
    ({ lae, xW, RVn, SKa, kKa, TKa } = c);
    R2 = RVn * RVn; S2 = SKa * SKa; constState = 'ok'; stats.constState = constState;
    return true;
  }
  let pool = { size: 0, l: null, u: null, d: null };
  let memo = null;

  function scratch(a) {
    if (pool.size < a) pool = { size: a, l: new Uint8Array(a), u: new Uint8Array(a), d: new Int32Array(a) };
    else { pool.l.fill(0, 0, a); pool.u.fill(0, 0, a); }
    return pool;
  }

  function fastImpl(e, t, r, n, o) {
    const a = t * r;
    const p = new Uint8Array(a);
    const sc = scratch(a);
    const l = sc.l, u = sc.u, d = sc.d;
    const o0 = o[0], o1 = o[1], o2 = o[2];
    let f = t, h = 0, m = r, g = 0;
    let x = 0, yy = 0;
    for (let T = 0; T < a; T += 1) {
      const k = T * n;
      const al = e[k + 3];
      if (al >= lae) { f = Math.min(f, x), h = Math.max(h, x), m = Math.min(m, yy), g = Math.max(g, yy); }
      if (al >= xW) {
        const I = e[k], R = e[k + 1], N = e[k + 2];
        const dr = I - o0, dg = R - o1, db = N - o2;
        if (within(dr, dg, db, RVn, R2)) l[T] = 1;
        else if (within(dr, dg, db, SKa, S2)) {
          const D = I * .2126 + R * .7152 + N * .0722, F = Math.max(I, R, N) - Math.min(I, R, N);
          if (D >= kKa && F <= TKa) l[T] = 1;
        }
      }
      x += 1; if (x === t) { x = 0; yy += 1; }
    }
    const b = Math.max(64, Math.ceil(a * 1e-4)), y = Math.max(b, Math.floor(a * .06)), A = [];
    for (let T = 0; T < a; T += 1) {
      if (!l[T] || u[T]) continue;
      let k = 0, I = 1; d[0] = T, u[T] = 1;
      let R = T % t, N = R, $ = Math.floor(T / t), D = $, F = !1, O = 0, M = 0, B = 0, U = 0, G = 0;
      for (; k < I;) {
        const ie = d[k]; k += 1;
        const ae = ie % t, pe = Math.floor(ie / t);
        R = Math.min(R, ae), N = Math.max(N, ae), $ = Math.min($, pe), D = Math.max(D, pe);
        const be = ie * n, he = e[be], me = e[be + 1], Te = e[be + 2], Re = he * .2126 + me * .7152 + Te * .0722;
        U += Re, G += Re * Re;
        if (within(he - o0, me - o1, Te - o2, RVn, R2)) B += 1;
        if (ae === 0 || ae === t - 1 || pe === 0 || pe === r - 1) F = !0;
        let ve;
        if (ae > 0) { ve = ie - 1; if (l[ve]) { if (!u[ve]) { u[ve] = 1; d[I] = ve; I += 1; } } else if (e[ve * n + 3] >= lae) O += 1; else M += 1; }
        if (ae + 1 < t) { ve = ie + 1; if (l[ve]) { if (!u[ve]) { u[ve] = 1; d[I] = ve; I += 1; } } else if (e[ve * n + 3] >= lae) O += 1; else M += 1; }
        if (pe > 0) { ve = ie - t; if (l[ve]) { if (!u[ve]) { u[ve] = 1; d[I] = ve; I += 1; } } else if (e[ve * n + 3] >= lae) O += 1; else M += 1; }
        if (pe + 1 < r) { ve = ie + t; if (l[ve]) { if (!u[ve]) { u[ve] = 1; d[I] = ve; I += 1; } } else if (e[ve * n + 3] >= lae) O += 1; else M += 1; }
      }
      // verbatim from the bundle
      let H = (N - R + 1) * (D - $ + 1), W = I / Math.max(1, H), z = Math.max(1, g - m + 1), j = D - $ + 1, q = N - R + 1, Y = Math.max(6, Math.ceil(z * .06)), J = Math.max(6, Math.ceil(j * .2)), X = B === 0, Z = U / Math.max(1, I), ee = Math.max(0, G / Math.max(1, I) - Z ** 2), te = Math.sqrt(ee), re = ($ + D) / 2 <= m + z * .52, le = O >= 8 && O > M * 2, ce = !X || j >= Math.max(8, Math.ceil(z * .1)) && q / Math.max(1, j) <= 6 && W >= .55 && te <= 24 && le;
      !F && I >= b && I <= y && W >= .35 && j >= Y && q >= J && re && O >= 8 && ce && A.push({ minX: R, maxX: N, minY: $, maxY: D, componentHeight: j, enclosedBySubject: le, paleOnly: X });
    }
    let v = A.filter(T => T.enclosedBySubject), xx = Math.max(1, h - f + 1), E = Math.max(12, Math.ceil(xx * .025));
    function w(T) { return v.some(k => { let I = Math.max(0, Math.max(T.minX, k.minX) - Math.min(T.maxX, k.maxX) - 1), N = Math.max(0, Math.min(T.maxY, k.maxY) - Math.max(T.minY, k.minY) + 1) / Math.max(1, Math.min(T.componentHeight, k.componentHeight)); return I <= E && N >= .55; }); }
    let S = 0, C = 0;
    for (let T of A) !T.enclosedBySubject && !w(T) || (S += 1, C += CKa({ candidate: l, data: e, channels: n, minX: T.minX, maxX: T.maxX, minY: T.minY, maxY: T.maxY, width: t, outputMask: p, preserveDarkStructure: T.paleOnly }));
    return { count: S, pixels: C, fraction: C / a, mask: p };
  }

  const okKey = o => Array.isArray(o) && o.length >= 3 && Number.isInteger(o[0]) && Number.isInteger(o[1]) && Number.isInteger(o[2])
    && o[0] >= 0 && o[0] <= 255 && o[1] >= 0 && o[1] <= 255 && o[2] >= 0 && o[2] <= 255;

  function fastKeyRegions(args) {
    stats.calls++;
    const { data: e, width: t, height: r, channels: n, key: o, includeMask: i = !1 } = args || {};
    if (memo && memo.data === e && memo.t === t && memo.r === r && memo.n === n && o && memo.k0 === o[0] && memo.k1 === o[1] && memo.k2 === o[2]) {
      const res = memo.res; memo = null; stats.memoHits++;
      return i ? res : { count: res.count, pixels: res.pixels, fraction: res.fraction, mask: null };
    }
    if (constState !== 'ok' && (constState.startsWith('mismatch') || !readConsts())) { stats.fallback++; return original.apply(this, arguments); }
    // early return of the original (cheap, and it allocates its own mask) -> original
    const c = o ? (o[0] + o[1] + o[2]) / 3 : 0;
    if (!o || n < 4 || Math.max(...o) - Math.min(...o) >= 80 || c < 180 || !okKey(o) || !(t > 0) || !(r > 0) || !Number.isInteger(t) || !Number.isInteger(r)
      || !e || e.length < t * r * n) { stats.fallback++; return original.apply(this, arguments); }
    const t0 = performance.now();
    let res;
    try { res = fastImpl(e, t, r, n, o); } catch (err) { stats.errors++; stats.lastError = String(err && err.message || err).slice(0, 200); return original.apply(this, arguments); }
    const ms = performance.now() - t0; stats.fast++; stats.ms += ms; if (ms > stats.maxMs) stats.maxMs = ms;
    if (i) return res;
    memo = { data: e, t, r, n, k0: o[0], k1: o[1], k2: o[2], res };
    queueMicrotask(() => { memo = null; });
    return { count: res.count, pixels: res.pixels, fraction: res.fraction, mask: null };
  }
  fastKeyRegions.__vfKeyRegionsFast = true;
  fastKeyRegions.__vfOrig = original;
  fastKeyRegions.stats = stats;
  fastKeyRegions.fastImpl = fastImpl;
  return fastKeyRegions;
}

module.exports = { createFastKeyRegions, within, VERSION, EXPECTED };
