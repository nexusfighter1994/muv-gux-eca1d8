'use strict';
// thumbnail-always v1 (2026-12-20). Owner: "Schau das bei vidforge nie die thumbnails vergessen werden die muessen irgendwie
// immer generiert werden" and "Auch ohne referenz wenn das spinnt muss er es schaffen ein thumbnail zu generieren finde nen weg!"
// 15.-19.12.: 9 finished videos had 0-2 of 3 thumbnails. 6x the reference analysis (vision LLM) failed after 10 min
// (Surplus image legs exhausted + Kie 410), 1x the reference image could not be fetched (CDN 404 + ClipVault miss),
// 1x an Openlux timeout per variant. The app then finishes the step with 0 thumbnails and never retries.
// This wraps the thumbnail set generator (used by the thumbnails step and by "regenerate thumbnails"):
//   1. the normal run (with the reference thumbnail);
//   2. if it throws or makes no thumbnail: the same run WITHOUT the reference (the app's own "generating thumbnails from
//      the video title and script" path: no reference fetch, no vision analysis), own checkpoint scope;
//   3. if that also fails: wait `waitSec`, then once more without the reference.
// Partial sets (1-2 thumbnails) are kept; the host cron vf-thumb-autofix.py regenerates those after the video finished.
// Knob /data/runtime/vf-thumbnail-always.json {enabled, noRefRetries, waitSec} (read per set). Stats on the wrapper.
const fs = require('fs');

const VERSION = 'thumbnail-always-v2';
const KNOB = '/data/runtime/vf-thumbnail-always.json';
const DEFAULTS = Object.freeze({ enabled: true, noRefRetries: 2, waitSec: 60 });

function readKnob(file = KNOB) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = { ...DEFAULTS };
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (Number.isInteger(raw.noRefRetries) && raw.noRefRetries >= 0 && raw.noRefRetries <= 5) out.noRefRetries = raw.noRefRetries;
    if (Number.isFinite(raw.waitSec) && raw.waitSec >= 0 && raw.waitSec <= 900) out.waitSec = raw.waitSec;
    return out;
  } catch {
    return { ...DEFAULTS };
  }
}

function newStats() {
  return { sets: 0, okFirst: 0, failedFirst: 0, noRefTries: 0, savedNoRef: 0, failedAll: 0, last: null };
}

const short = e => String(e?.message || e || '').slice(0, 300);

function isAbort(e) {
  return !!e && (e.name === 'AbortError' || /\babort(ed)?\b|cancel(l)?ed/i.test(String(e.message || '')));
}

function wrapSetGenerator(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbAlways) return original;
  const stats = native.stats || newStats();
  const knob = typeof native.readKnob === 'function' ? native.readKnob : readKnob;
  const sleep = typeof native.sleep === 'function' ? native.sleep : ms => new Promise(r => setTimeout(r, ms));
  async function thumbnailAlwaysSet(args) {
    let cfg;
    try { cfg = knob(); } catch { cfg = { ...DEFAULTS }; }
    if (!cfg.enabled || !args || typeof args !== 'object') return original.apply(this, arguments);
    stats.sets += 1;
    const ctx = args.ctx || {};
    const emit = typeof ctx.emit === 'function' ? ctx.emit : () => {};
    const aborted = () => { try { if (typeof ctx.checkAbort === 'function') ctx.checkAbort(); return false; } catch { return true; } };
    let lastErr = null;
    let list = null;
    try {
      list = await original.call(this, args);
      if (Array.isArray(list) && list.length > 0) { stats.okFirst += 1; return list; }
      lastErr = new Error('no thumbnail was made');
    } catch (e) {
      lastErr = e;
      if (isAbort(e) || aborted()) throw e;
    }
    stats.failedFirst += 1;
    const hadRef = !!(args.refThumbnailUrl || args.hookFrameReference);
    const scope = args.scopeId || 'thumbnails';
    for (let i = 1; i <= cfg.noRefRetries; i += 1) {
      if (aborted()) break;
      if (i > 1 && cfg.waitSec > 0) await sleep(cfg.waitSec * 1000);
      stats.noRefTries += 1;
      emit({
        level: 'warn',
        step: 'thumbnails',
        message: `Thumbnail safety net: ${hadRef ? 'the run with the reference thumbnail' : 'the thumbnail run'} made no thumbnail (${short(lastErr)}) — making them from the video title and script without the reference (try ${i} of ${cfg.noRefRetries}).`,
      });
      try {
        list = await original.call(this, {
          ...args,
          refThumbnailUrl: null,
          hookFrameReference: null,
          derivedFromReferenceVideo: false,
          scopeId: `${scope}-noref${i}`,
        });
        if (Array.isArray(list) && list.length > 0) {
          stats.savedNoRef += 1;
          stats.last = { at: new Date().toISOString(), jobId: ctx.jobId || null, try: i, count: list.length };
          emit({ step: 'thumbnails', message: `Thumbnail safety net: ${list.length} thumbnail(s) made without the reference (try ${i}).`, data: { count: list.length, try: i } });
          return list;
        }
        lastErr = new Error('no thumbnail was made');
      } catch (e) {
        lastErr = e;
        if (isAbort(e)) throw e;
      }
    }
    stats.failedAll += 1;
    stats.last = { at: new Date().toISOString(), jobId: ctx.jobId || null, error: short(lastErr) };
    if (Array.isArray(list)) return list;
    throw lastErr;
  }
  thumbnailAlwaysSet.__vfThumbAlways = true;
  thumbnailAlwaysSet.stats = stats;
  thumbnailAlwaysSet.original = original;
  return thumbnailAlwaysSet;
}

// ---- top-up (owner 20.12.: "Mit weniger als 3 keinen neuen satz sondern nur das fehlende nachgenerieren") ----
// A finished video with 1-2 of its thumbnails keeps them; only the missing ones are made (same intake, title, reference,
// directions; the variant count of this run = the missing count) and appended. 0 thumbnails -> the full count.
// Mirrors the app's own "regenerate thumbnails" (Akr) except: count, keep the existing set, no archive. The generator is
// the live (wrapped) set generator; a run with the reference that fails is repeated without it (wrapSetGenerator).
// native: { loadJob(id) -> {job, pipeline}, prior(pipeline) -> priorResults, emit(evt), parseSnapshot(json), setDir(slug, setId),
//           db() -> better-sqlite3, nowIso(), ref(intake) -> {url, derivedFromReferenceVideo}, generator(args), uuid() }
function countOf(raw) {
  try { const v = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw; return Array.isArray(v) ? v : []; } catch { return []; }
}

function createTopUp(native, opts = {}) {
  const runs = new Map();
  const stats = { started: 0, done: 0, failed: 0, added: 0, last: null };
  const maxRunning = opts.maxRunning || 2;
  const fallbackWant = opts.want || 3;
  const generator = wrapSetGenerator(args => native.generator(args), { readKnob: opts.readKnob, sleep: opts.sleep, stats: newStats() });
  async function run(jobId) {
    const { job, pipeline } = native.loadJob(jobId) || {};
    if (!job || !pipeline?.project_slug) throw new Error('This video no longer exists.');
    if (job.status !== 'completed') throw new Error('not_finished');
    const have = countOf(pipeline.thumbnails_json);
    const snap = native.parseSnapshot(job.generation_snapshot_json ?? null) || {};
    const c = snap.thumbnailVariantsCount;
    const want = Number.isInteger(c) && c >= 1 && c <= 8 ? c : fallbackWant;
    const missing = want - have.length;
    if (missing <= 0) return { added: 0, have: have.length, want };
    const prior = native.prior(pipeline) || {};
    const intakeRaw = prior.intake;
    if (!intakeRaw) throw new Error('This video has no intake on record.');
    if (intakeRaw.translation && intakeRaw.translation.translateThumbnailText !== true) throw new Error('translated video reuses the source thumbnails');
    const title = prior.script?.translation?.title || null;
    const intake = title ? { ...intakeRaw, videoTitle: title } : intakeRaw;
    const slug = intake.projectSlug || pipeline.project_slug;
    const emit = e => native.emit({ jobId, ...e });
    const { url, derivedFromReferenceVideo } = native.ref(intake) || {};
    const setId = `topup-${native.uuid()}`;
    const outDir = native.setDir(slug, setId);
    const ctx = {
      jobId, job, priorResults: prior,
      generationSnapshot: { ...snap, thumbnailVariantsCount: missing },
      emit, updateFields: () => {}, setStageDetail: () => {}, checkAbort: () => {},
      db: native.db(), nowIso: native.nowIso, deps: {},
    };
    emit({ step: 'thumbnails', message: `Thumbnail top-up: ${have.length} of ${want} thumbnails exist — making only the ${missing} missing one(s); the existing ones stay.` });
    const made = await generator({ ctx, intake, slug, refThumbnailUrl: url || null, derivedFromReferenceVideo: !!derivedFromReferenceVideo,
      hookFrameReference: null, scopeId: `thumbnails-topup-${setId}`, outDir, persistEach: false });
    const fresh = (Array.isArray(made) ? made : []).filter(t => t && typeof t.path === 'string' && t.path).slice(0, missing);
    if (!fresh.length) throw new Error('No new thumbnail could be made.');
    const db = native.db();
    const now = native.nowIso();
    let merged = null;
    db.transaction(() => {
      const cur = countOf(db.prepare('SELECT thumbnails_json FROM pipeline_jobs WHERE job_id = ?').get(jobId)?.thumbnails_json);
      merged = [...cur, ...fresh.filter(f => !cur.some(x => x?.path === f.path))].slice(0, Math.max(want, cur.length));
      db.prepare('UPDATE pipeline_jobs SET thumbnails_json = ?, thumbnail_path = ?, updated_at = ? WHERE job_id = ?')
        .run(JSON.stringify(merged), merged[0].path, now, jobId);
    })();
    emit({ step: 'thumbnails', message: `Thumbnail top-up: added ${merged.length - have.length} thumbnail(s); now ${merged.length} of ${want}.`, data: { added: merged.length - have.length, total: merged.length } });
    return { added: merged.length - have.length, have: merged.length, want };
  }
  function start(jobId) {
    const id = String(jobId);
    const cur = runs.get(id);
    if (cur && cur.status === 'running') return { status: 'running' };
    const running = [...runs.values()].filter(r => r.status === 'running').length;
    if (running >= maxRunning) return { status: 'busy', running };
    const rec = { status: 'running', startedAt: new Date().toISOString() };
    runs.set(id, rec);
    stats.started += 1;
    Promise.resolve().then(() => run(id)).then(r => {
      Object.assign(rec, { status: 'done', endedAt: new Date().toISOString(), result: r });
      stats.done += 1; stats.added += r.added || 0; stats.last = { jobId: id, ...r };
    }, e => {
      Object.assign(rec, { status: 'failed', endedAt: new Date().toISOString(), error: String(e?.message || e).slice(0, 300) });
      stats.failed += 1; stats.last = { jobId: id, error: rec.error };
      try { native.emit({ jobId: id, level: 'warn', step: 'thumbnails', message: `Thumbnail top-up failed: ${rec.error}` }); } catch { /* ignore */ }
    });
    return { status: 'started' };
  }
  function status(jobId) {
    const r = runs.get(String(jobId));
    return r ? { ...r } : { status: 'none' };
  }
  return { start, status, run, runs, stats, version: VERSION };
}

module.exports = { VERSION, KNOB, DEFAULTS, readKnob, newStats, wrapSetGenerator, isAbort, createTopUp, countOf };
