'use strict';
// Pause map release (2026-11-30, owner: "Schau lieber wieso das video blockierte und fixe es nicht das ding
// pausieren da muss ne echte loesung her").
//
// What happened: db3aa71f stayed in "pausing" for 114 minutes (11:47:53Z - 13:42:05Z). A video in that state
// does nothing, cannot be resumed (the app answers 409 until it is "paused") and still holds one of the video
// slots. The cause: the app's pause action hands back the video's waiting LANE requests, but not its 3D map
// renders. Those wait in a queue of their own that renders one map at a time (51-56 were waiting, about one per
// 80 s), and the video's run cannot end before its map has had its turn. When that one waiting map was handed
// back with the app's own function, the video was "paused" two seconds later and could be resumed.
//
// What this does: it wraps the pause action. When the app answers "pausing", the WAITING maps of that video are
// handed back with the function the app itself uses when a video ends. A map that is being rendered right now
// is left alone and finishes. Nothing else about the pause changes; any error in here is swallowed.

const VERSION = 1;

function pausedError() {
  const error = new Error('Job paused');
  error.name = 'PipelinePausedError';
  error.noRetry = true;
  return error;
}

function wrapPause(original, { release, log = message => console.log(message), stats = null } = {}) {
  if (typeof original !== 'function') throw new TypeError('pause action expected');
  if (typeof release !== 'function') throw new TypeError('map release function expected');
  if (original.__vfPauseMapRelease) return original;
  const st = stats || { version: VERSION, pauses: 0, pausing: 0, released: 0, errors: 0, lastAt: null, lastJob: null };

  const after = (jobId, out) => {
    try {
      st.pauses += 1;
      if (!out || out.ok !== true || out.status !== 'pausing') return;
      st.pausing += 1;
      st.lastAt = new Date().toISOString();
      st.lastJob = jobId == null ? null : String(jobId).slice(0, 8);
      const count = Number(release(jobId, pausedError())) || 0;
      st.released += count;
      if (count > 0) log(`[vf-pause-maps] ${st.lastJob}: handed back ${count} waiting 3D map render(s) so the pause can finish`);
    } catch { st.errors += 1; }
  };

  const wrapped = function pauseAndReleaseMaps(jobId, ...rest) {
    const out = original.call(this, jobId, ...rest);
    if (out && typeof out.then === 'function') return out.then(value => { after(jobId, value); return value; });
    after(jobId, out);
    return out;
  };
  wrapped.__vfPauseMapRelease = true;
  wrapped.__vfOriginal = original;
  wrapped.stats = st;
  return wrapped;
}

module.exports = { VERSION, pausedError, wrapPause };
