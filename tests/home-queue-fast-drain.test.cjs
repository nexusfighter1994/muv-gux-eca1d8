// The fast drain must claim exactly the same waiters, in the same order, as the original sort-based drain.
const assert = require('node:assert');
const { createFastDrain } = require(process.argv[2] || './home-queue-fast-drain.cjs');
const homePoolClaim = require(process.argv[3] || './home-pool-claim.cjs');

function world(seed) {
  let x = seed >>> 0; const rnd = () => (x = (x * 1664525 + 1013904223) >>> 0) / 4294967296;
  const jobs = Array.from({ length: 6 }, (_, i) => ({ id: 'job-' + i, priority: `${rnd() < .3 ? 1 : 4}|0${Math.floor(rnd() * 9)}|2026-11-29T0${i}:00:00.000Z|job-${i}` }));
  const kinds = ['video-trim', 'video-normalize', 'video-normalize-candidate', 'native-recovery', undefined];
  const waiters = Array.from({ length: 40 + Math.floor(rnd() * 400) }, (_, i) => { const j = jobs[Math.floor(rnd() * jobs.length)]; const comp = rnd() < .12;
    return { jobId: j.id, priority: rnd() < .03 ? '' : j.priority, seq: Math.floor(rnd() * 5000), resourceKey: comp ? 'fflowComposition' : (rnd() < .05 ? 'siglip' : 'ffmpeg'),
      homeKind: comp ? undefined : kinds[Math.floor(rnd() * kinds.length)], opKey: null, quality: null }; });
  const aborted = new Set(rnd() < .5 ? [jobs[0].id] : []);
  return { waiters, aborted, cap: 1 + Math.floor(rnd() * 16), capacity: 5 + Math.floor(rnd() * 40), ready: Math.floor(rnd() * 14), gateEvery: 3 + Math.floor(rnd() * 40) };
}

function setup(w, useFast) {
  const scopes = new Map(); const state = { waiters: [...w.waiters] }; const claimed = []; let n = 0, gateCalls = 0;
  const candidate = x => x.homeKind === 'video-normalize-candidate';
  const candidateCount = () => Array.from(scopes.values()).filter(s => s.candidate).length;
  const isAborted = id => w.aborted.has(id);
  const eligible = x => x.homeKind !== 'native-recovery' && (x.resourceKey === 'fflowComposition'
    || x.resourceKey === 'ffmpeg' && ['video-trim', 'video-normalize', 'video-normalize-candidate'].includes(x.homeKind)) && !isAborted(x.jobId);
  const capacity = () => w.capacity; const candidateCap = () => w.cap;
  const canClaim = homePoolClaim.makeCanClaim({ getCapacity: capacity, readPool: () => ({ mode: 'home-only', ready: true, checkedAt: Date.now(), readyWorkers: w.ready }) });
  const claimable = x => (!candidate(x) || candidateCount() < candidateCap()) && canClaim(candidate(x) ? { ...x, homeKind: 'video-normalize' } : x, Array.from(scopes.values()));
  const memoryGate = async () => (++gateCalls % w.gateEvery !== 0);
  const claim = (x, scope) => { claimed.push([x.jobId, x.seq, x.homeKind || 'composition', scope.kind, !!scope.candidate]); state.waiters.splice(state.waiters.indexOf(x), 1); };
  const newNonce = () => 'n' + (++n); const getState = () => state;
  let draining = false;
  const original = async () => { if (draining) return; draining = true; try { while (scopes.size < capacity()) { const st = getState();
    const ordered = st.waiters.filter(eligible).filter(claimable).sort((a, b) => a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : a.seq - b.seq);
    if (!ordered.length) break; const x = ordered[0];
    const allowed = await memoryGate({ key: 'ffmpegHome' }); if (!(allowed === true || allowed?.allowed === true)) break;
    if (!st.waiters.includes(x) || !eligible(x) || !claimable(x)) continue; if (scopes.size >= capacity()) break;
    const scope = { jobId: x.jobId, nonce: newNonce(), resourceKey: x.resourceKey, kind: candidate(x) ? 'video-normalize' : x.homeKind || 'composition', ...(candidate(x) ? { candidate: true } : {}), opKey: null, quality: null };
    scopes.set(scope.nonce, scope); claim(x, scope); } } finally { draining = false; } };
  const fast = createFastDrain({ scopes, capacity, getState, memoryGate, claim, candidate, eligible, claimable, candidateCap, canClaim, newNonce });
  return { drain: useFast ? fast.drain : original, claimed, scopes, counters: fast.counters };
}

(async () => {
  let total = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const w = world(seed); const a = setup(w, false), b = setup(w, true);
    for (let round = 0; round < 3; round++) { await a.drain(); await b.drain(); // release a few scopes between rounds, the same in both
      let k = 0; for (const key of [...a.scopes.keys()]) if (k++ % 3 === 0) { a.scopes.delete(key); b.scopes.delete(key); } }
    assert.deepStrictEqual(b.claimed, a.claimed, 'seed ' + seed); total += a.claimed.length;
  }
  console.log('fast drain = original drain for 400 random worlds,', total, 'claims compared');
  // speed on a lane like the live one
  const big = world(7); big.waiters = Array.from({ length: 3760 }, (_, i) => ({ jobId: 'job-' + (i % 7), priority: `4|0${i % 7}|2026-11-29T07:53:47.346Z|2026-11-27T11:30:00.298Z|05f94ec2-0e1b-4041-90be-15eedf20418${i % 7}`, seq: 100000 - i, resourceKey: 'ffmpeg', homeKind: i % 40 === 0 ? 'video-trim' : 'video-normalize-candidate', opKey: null, quality: null }));
  big.capacity = 40; big.cap = 16; big.ready = 13; big.gateEvery = 1e9; big.aborted = new Set();
  for (const useFast of [false, true]) { const s = setup(big, useFast); const t0 = process.hrtime.bigint(); await s.drain(); console.log(useFast ? 'fast    ' : 'original', 'drain with 3760 waiters:', Number(process.hrtime.bigint() - t0) / 1e6, 'ms,', s.claimed.length, 'claims'); }
})().catch(e => { console.log('TEST FAILED', e.message); process.exit(1); });
