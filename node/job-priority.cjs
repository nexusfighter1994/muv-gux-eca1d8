'use strict';
// Finish-first job priority: the further a running video is, the earlier the
// native scheduler serves it. Rank = pipeline phase (assembly > composing chunks
// > rendering segments > planning > preparation; with earlyPhasePriority planning and
// preparation come first), then progress inside the phase
// in 5% buckets (stable, no flapping), then original start time. Uses the native
// progress function (same numbers the UI shows) and rewrites ONLY registered
// job priorities plus their own non-interactive waiters; interactive "" stays first.

const TIERS = { completed: 0, assembly: 0, 'chunk-composition': 1, segments: 2, planning: 3, preparation: 4 };
// /custom "Prioritize jobs until segment rendering" (scheduling-settings.cjs earlyPhasePriority):
// the short steps before segment rendering hold a whole video, so those jobs go first
// (planning before preparation); from segment rendering on the order is finish-first again.
const EARLY_TIERS = { planning: 0, preparation: 1, completed: 2, assembly: 2, 'chunk-composition': 3, segments: 4 };
const UNKNOWN_TIER = 5;
const { schedulingSettings } = require('./scheduling-settings.cjs');
let vfWaitersFast = null;
try { vfWaitersFast = require('./vf-waiters-fast.cjs'); } catch {}
const BUCKETS = 20;
// vf-custom:job-pin-v1 (2026-12-10, owner: "Ha" = yes to "8e12a241 vorziehen?"): jobs listed in /data/runtime/vf-job-pin.json
// {"jobs": ["<job id or its first 8+ characters>"]} rank at the top of their phase tier (progress bucket 00), so a video
// that waits for hours behind nearly finished ones gets its slots. Read at most every 5 s; empty list or no file = off.
const PIN_FILE = '/data/runtime/vf-job-pin.json';
function createPinReader({ file = PIN_FILE, read = path => require('node:fs').readFileSync(path, 'utf8'), now = Date.now } = {}) {
  let at = -Infinity, pins = [];
  return () => {
    const t = now();
    if (t - at < 5000 && t >= at) return pins;
    at = t; pins = [];
    try {
      const jobs = JSON.parse(read(file))?.jobs;
      if (Array.isArray(jobs)) pins = jobs.filter(j => typeof j === 'string' && /^[0-9a-f-]{8,36}$/i.test(j)).map(j => j.toLowerCase());
    } catch {}
    return pins;
  };
}
const isPinned = (jobId, pins) => pins.some(p => String(jobId).toLowerCase().startsWith(p));

// vf-custom:planning-tier0-guard-v1 (2026-11-28): once a job has completed segments
// (completedSegments > 0), transient basis === 'planning' (e.g. while totalSegments is null)
// stays in 'segments' (Tier 4 under earlyPhasePriority) instead of jumping to Tier 0 (0|xx)
// ahead of assembly / chunk-composition / 90%-done jobs.
function effectiveBasis(d) {
  if (d?.basis === 'planning' && Number.isFinite(d.completedSegments) && d.completedSegments > 0) return 'segments';
  return d?.basis;
}

function phaseFraction(d) {
  const ratio = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > 0 ? Math.max(0, Math.min(1, a / b)) : 0);
  switch (effectiveBasis(d)) {
    case 'chunk-composition': return ratio(d.completedChunks, d.totalChunks);
    case 'segments': return ratio(d.completedSegments, d.totalSegments);
    case 'planning': return ratio(d.plannedChunks, d.totalChunks);
    case 'preparation': return ratio(d.progress, 0.175);
    default: return 1;
  }
}

// Short-video lift (2026-11-19, owner: newly queued short videos must not wait behind long
// ones): while rendering segments, a video with at most shortMax segments ranks like chunk
// composition, i.e. before every long video that is still rendering segments. Long videos
// that already compose chunks keep their place. shortMax 0 = off.
function isShort(detail, shortMax) {
  return shortMax > 0 && effectiveBasis(detail) === 'segments' && Number.isFinite(detail.totalSegments)
    && detail.totalSegments > 0 && detail.totalSegments <= shortMax;
}

function rankKey(jobId, detail, row, { early = false, shortMax = 0, pinned = false } = {}) {
  const tiers = early ? EARLY_TIERS : TIERS;
  const tier = isShort(detail, shortMax) ? tiers['chunk-composition'] : tiers[effectiveBasis(detail)] ?? UNKNOWN_TIER;
  const bucket = pinned ? BUCKETS : Math.max(0, Math.min(BUCKETS, Math.floor(phaseFraction(detail) * BUCKETS + 1e-9)));
  const stamp = v => (typeof v === 'string' && v ? v : '~');
  return `${tier}|${String(BUCKETS - bucket).padStart(2, '0')}|${stamp(row?.started_at)}|${stamp(row?.queued_at)}|${jobId}`;
}

function createJobPriority({ getJobs, getLanes, progress, getDb, wake = () => {}, intervalMs = 5000,
  setTimer = setInterval, clearTimer = clearInterval, settings = schedulingSettings, readPins = createPinReader() }) {
  for (const [name, fn] of Object.entries({ getJobs, getLanes, progress, getDb, wake })) {
    if (typeof fn !== 'function') throw new TypeError(name + ' must be a function');
  }
  const stats = { ticks: 0, changes: 0, waitersUpdated: 0, errors: 0, lastError: null, at: null, top: [] };
  let statement = null, statementDb = null, timer = null;

  function times(jobId) {
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') return null;
    if (statementDb !== db) { statement = db.prepare('SELECT started_at, queued_at FROM queue_jobs WHERE id = ?'); statementDb = db; }
    return statement.get(jobId) || null;
  }

  function shortMaxOf(s) {
    const n = Number(s?.shortVideoMaxSegments);
    return s?.shortVideoPriority === true && Number.isFinite(n) && n > 0 ? n : 0;
  }

  function keyFor(jobId, early = settings().earlyPhasePriority === true, shortMax = shortMaxOf(settings())) {
    let detail = null, row = null;
    try { detail = progress(jobId); } catch { detail = null; }
    try { row = times(jobId); } catch { row = null; }
    let pinned = false;
    try { pinned = isPinned(jobId, readPins()); } catch { pinned = false; }
    return rankKey(jobId, detail, row, { early, shortMax, pinned });
  }

  function tick() {
    try {
      const jobs = getJobs(), lanes = getLanes();
      if (!(jobs instanceof Map) || !(lanes instanceof Map)) return 0;
      if (vfWaitersFast && process.env.VF_WAITERS_FAST !== '0') {
        try { vfWaitersFast.install(lanes); } catch {}
      }
      const current = settings();
      const updates = new Map(), early = current.earlyPhasePriority === true, shortMax = shortMaxOf(current);
      stats.early = early;
      stats.shortMax = shortMax;
      for (const [jobId, job] of jobs) {
        if (!job || typeof job.priority !== 'string' || job.priority === '') continue;
        const key = keyFor(jobId, early, shortMax);
        if (key !== job.priority) updates.set(jobId, { old: job.priority, key });
      }
      stats.ticks++;
      stats.at = new Date().toISOString();
      stats.top = [...jobs].map(([id, j]) => [updates.get(id)?.key ?? j.priority, id]).sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .slice(0, 3).map(([priority, jobId]) => ({ jobId, priority }));
      for (const [jobId, { key }] of updates) jobs.get(jobId).priority = key;
      let syncedWaiters = 0;
      for (const lane of lanes.values()) {
        for (const w of lane?.waiters ?? []) {
          if (!w || typeof w.priority !== 'string' || w.priority === '') continue;
          const target = jobs.get(w.jobId)?.priority;
          if (typeof target === 'string' && target !== '' && w.priority !== target) {
            w.priority = target;
            syncedWaiters++;
            stats.waitersUpdated++;
          }
        }
      }
      if (!updates.size && !syncedWaiters) return 0;
      stats.changes += updates.size;
      try { const pumped = wake(); if (pumped && typeof pumped.catch === 'function') pumped.catch(() => {}); }
      catch { /* Pumps also run on the next scheduler event. */ }
      return updates.size;
    } catch (error) {
      stats.errors++;
      stats.lastError = String(error?.message || error).slice(0, 200);
      return 0;
    }
  }

  function start() {
    if (timer) return false;
    timer = setTimer(tick, intervalMs);
    timer?.unref?.();
    return true;
  }
  function stop() { if (timer) clearTimer(timer); timer = null; }
  return { tick, start, stop, keyFor, stats };
}

module.exports = { createJobPriority, rankKey, phaseFraction, effectiveBasis, isShort, TIERS, EARLY_TIERS, createPinReader, isPinned, PIN_FILE };
