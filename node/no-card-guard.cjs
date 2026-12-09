'use strict';
// vf-custom:no-card-guard-v1
// 2026-11-30, owner: "bevor er safe visuals macht soll er lieber nochmal die ganze kette probieren und 3 mal
// broll image bis er wirklich nix findet und dann statt safe visuals soll er das video pausieren denn dann
// stimmt ja eh etwas nicht."
//
// What happened: when the web image search and the AI image route failed together, the dispatcher fell
// through its chain and rendered safe_visual, a dark card with the spoken sentence. 259d287d got 286 of them
// out of 1,030 segments, 4b2817f8 94 within ten minutes, and 24 older videos had been finished that way.
//
// What this does: it wraps the segment dispatcher (outside the authorization retry). A dispatch counts as
// "nothing found" when it comes back failed (segment-fallbacks.cjs has taken the card out of the chains) or
// when it still comes back as a card for a segment that was planned as something else. Then the whole chain
// runs again, `rounds` times in total with a pause in between, so every step including the b-roll image is
// tried that often. If nothing was found in any round, the video is paused through the app's own pause
// action and this dispatch waits until the pipeline stops it. No card is ever handed back.
// Avatar scenes, e-book promos, canvas beats and segments planned as safe_visual pass through untouched.
//
// Hot knob (read on every dispatch): /data/runtime/vf-no-card.json
//   {"enabled": true, "rounds": 3, "delaysSec": [30, 90], "pauseWaitSec": 600}
// Every hold is appended to /data/runtime/vf-no-card.jsonl.
const fs = require('node:fs');

const VERSION = 1;
const FILE = '/data/runtime/vf-no-card.json';
const LOG_FILE = '/data/runtime/vf-no-card.jsonl';
const DEFAULTS = Object.freeze({ enabled: true, rounds: 3, delaysSec: Object.freeze([30, 90]), pauseWaitSec: 600 });
const CARD = 'safe_visual';
const UNTOUCHED = new Set([CARD, 'ebook_promo', 'canvas_beat', 'main_talking_head', 'reaction_cam', 'split_screen']);
const SLICE_MS = 2000;

function readConfig(file = FILE, readFile = fs.readFileSync) {
  let raw = {};
  try { raw = JSON.parse(readFile(file, 'utf8')) || {}; } catch { raw = {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const rounds = Number(raw.rounds);
  const wait = Number(raw.pauseWaitSec);
  const delays = Array.isArray(raw.delaysSec) ? raw.delaysSec.map(Number).filter(v => Number.isFinite(v) && v >= 0 && v <= 3600) : [];
  return {
    enabled: raw.enabled !== false,
    rounds: Number.isInteger(rounds) && rounds >= 1 && rounds <= 10 ? rounds : DEFAULTS.rounds,
    delaysSec: delays.length ? delays : [...DEFAULTS.delaysSec],
    pauseWaitSec: Number.isFinite(wait) && wait >= 0 && wait <= 3600 ? wait : DEFAULTS.pauseWaitSec,
  };
}

// "Nothing found": the chain ended without a visual, or with the card although something else was planned.
function nothingFound(result, planned) {
  if (!result || typeof result !== 'object') return false;
  if (result.status === 'failed') return true;
  return result.status === 'succeeded' && result.finalType === CARD && planned !== CARD;
}

// One short line per failed step of the last round, for the log.
function failedSteps(result) {
  const attempts = result && Array.isArray(result.attempts) ? result.attempts : [];
  const steps = attempts.filter(a => a && a.outcome === 'failed').map(a => `${a.type}: ${String(a.error || a.errorCode || 'failed').replace(/\s+/g, ' ').slice(0, 110)}`);
  if (steps.length) return steps.slice(-6);
  return result && result.error ? [String(result.error).replace(/\s+/g, ' ').slice(0, 200)] : [];
}

function defaultSleep(ms) {
  return new Promise(resolve => { const t = setTimeout(resolve, ms); if (t && typeof t.unref === 'function') t.unref(); });
}

function appendHold(entry, file = LOG_FILE) {
  try { fs.appendFileSync(file, JSON.stringify(entry) + '\n'); } catch { /* the log must never break a render */ }
}

function wrapDispatch(original, { sleep = defaultSleep, now = () => Date.now(), read = readConfig, isAborted = () => false,
  pauseJob = async () => false, log = message => console.log(message), record = appendHold, stats = null } = {}) {
  if (typeof original !== 'function') throw new TypeError('dispatch must be a function');
  if (original.__vfNoCard) return original;
  const st = stats || { dispatches: 0, emptyRounds: 0, rescued: 0, holds: 0, pauseRequested: 0, pauseFailed: 0, waiting: 0, lastAt: null, lastJob: null };
  const aborted = args => {
    try { return !!(isAborted(args && args.jobId) || (args && args.deps && args.deps.signal && args.deps.signal.aborted)); } catch { return false; }
  };
  const say = message => { try { log(message); } catch { /* logging must never break a render */ } };
  // Many segments of one video can reach the hold at the same moment: the app is asked to pause it once.
  const pausing = new Map();
  const requestPause = (jobId, reason) => {
    const known = pausing.get(jobId);
    if (known && now() - known.at < 120000) return known.promise;
    st.pauseRequested++;
    const promise = Promise.resolve().then(() => pauseJob(jobId, reason)).then(ok => ok === true);
    pausing.set(jobId, { at: now(), promise });
    if (pausing.size > 200) pausing.delete(pausing.keys().next().value);
    return promise;
  };
  // Waits in slices. The pipeline's own abort check may throw (canceled, paused): that error is passed on.
  const wait = async (args, ms) => {
    st.waiting++;
    try {
      for (let left = ms; left > 0 && !aborted(args); left -= SLICE_MS) {
        if (args && typeof args.checkAbort === 'function') args.checkAbort();
        await sleep(Math.min(SLICE_MS, left));
      }
    } finally { st.waiting--; }
  };

  const wrapped = async function dispatchWithoutCard(args) {
    const planned = args && args.segment && args.segment.type;
    let cfg;
    try { cfg = read(); } catch { cfg = { ...DEFAULTS, delaysSec: [...DEFAULTS.delaysSec] }; }
    if (!cfg.enabled || !planned || UNTOUCHED.has(planned)) return original.call(this, args);
    st.dispatches++;
    const jobId = args.jobId;
    const where = `${jobId ? String(jobId).slice(0, 8) : '?'} chunk ${args.chunkNumber != null ? args.chunkNumber : '?'} segment ${args.segment.segment_id != null ? args.segment.segment_id : '?'} (${planned})`;
    let result;
    for (let round = 1; round <= cfg.rounds; round++) {
      result = await original.call(this, args);
      if (!nothingFound(result, planned)) {
        if (round > 1) st.rescued++;
        return result;
      }
      st.emptyRounds++;
      st.lastAt = new Date(now()).toISOString(); st.lastJob = jobId ? String(jobId).slice(0, 8) : null;
      if (aborted(args)) return result;
      if (round < cfg.rounds) {
        const delaySec = cfg.delaysSec[Math.min(round - 1, cfg.delaysSec.length - 1)];
        say(`[vf-no-card] ${where}: round ${round}/${cfg.rounds} found no visual (${failedSteps(result).join(' | ') || 'no detail'}); the whole chain runs again in ${delaySec} s`);
        await wait(args, delaySec * 1000);
        if (aborted(args)) return result;
      }
    }
    // Nothing in any round: hold the video instead of a text card.
    st.holds++;
    const steps = failedSteps(result);
    const reason = `No image, animation or clip could be found for chunk ${args.chunkNumber != null ? args.chunkNumber : '?'} segment ${args.segment.segment_id != null ? args.segment.segment_id : '?'} (${planned}) in ${cfg.rounds} full rounds. The video is paused instead of showing a text card.`;
    say(`[vf-no-card] ${where}: ${reason} Last round: ${steps.join(' | ') || 'no detail'}`);
    let paused = false, pauseError = null;
    try { paused = await requestPause(jobId, reason); } catch (e) { pauseError = String((e && e.message) || e).slice(0, 200); }
    if (!paused) st.pauseFailed++;
    try {
      record({ at: new Date(now()).toISOString(), job: jobId || null, chunk: args.chunkNumber != null ? args.chunkNumber : null,
        segment: args.segment.segment_id != null ? args.segment.segment_id : null, planned, rounds: cfg.rounds, paused, pauseError, steps });
    } catch { /* the log must never break a render */ }
    // The pipeline stops this dispatch with its own "paused" error as soon as the pause has taken effect.
    await wait(args, cfg.pauseWaitSec * 1000);
    if (args && typeof args.checkAbort === 'function') args.checkAbort();
    // The pause did not arrive: stop the run anyway (the app holds the video), but never hand back a card.
    const error = new Error(reason);
    error.name = 'VfNoVisualHoldError';
    error.code = 'vf_no_visual_hold';
    error.pauseRun = true;
    error.noRetry = true;
    throw error;
  };
  wrapped.__vfNoCard = true;
  wrapped.__vfOriginal = original;
  if (original.__vfAuthRetry) wrapped.__vfAuthRetry = true; // keeps wrapDispatchAuthRetry idempotent
  wrapped.stats = st;
  return wrapped;
}

module.exports = { VERSION, FILE, LOG_FILE, DEFAULTS, CARD, UNTOUCHED, readConfig, nothingFound, failedSteps, wrapDispatch };
