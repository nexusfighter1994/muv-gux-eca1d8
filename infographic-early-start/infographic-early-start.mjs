// vf-custom:infographic-early-start-v1 (2026-12-03, owner: "Manche infographics starten erst nach sekunden pause
// fixe das wieder").
//
// The Remotion infographics hold their build until the narration says the figure (inputProps.spoken_cue, seconds
// from the clip start): beats() starts the chart at start_sec / ends it at land_sec, bar charts and timelines start
// every item at item_secs[i]. When that moment is late - or the cue latched onto a later number, e.g. "vierzig
// Millionen" at 6 s while "dreissig Millionen" opens the clip - the clip shows only the title on an empty ring or
// axis for 5-6 s (measured 03.12.: 20 of 152 recent infographics had a still stretch of 1.5-5.5 s right after the
// title; data appeared at 5.0-6.2 s).
//
// Rule: a cue part whose first motion would land later than EARLY_START_SEC is dropped, so the template's own rhythm
// applies (build from 0.22 s, 55 % of the clip). Cue parts that start in time stay, so in-sync charts keep their sync.
// label_sec is kept (labels still appear on their words). Runs in render.mjs after the timeline cue hook; render.mjs
// is not part of the prebundle source hash, so no bundle rebuild is needed.
export const MARK = 'vf-custom:infographic-early-start-v1';
export const EARLY_START_SEC = 1.0;

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Native default build length in seconds (infographic/motion.ts beats(): 55 % of the clip, 1.1-2.8 s). */
export function defaultBuildSec(seconds) {
  return Math.min(2.8, Math.max(Math.min(1.1, seconds * 0.62), seconds * 0.55));
}

/** Returns { cue, dropped } with late parts of the cue removed. */
export function earlyCue(cue, seconds) {
  if (!cue || typeof cue !== 'object') return { cue, dropped: [] };
  const out = { ...cue };
  const dropped = [];
  const start = finite(cue.start_sec);
  const land = finite(cue.land_sec);
  if (start !== null) {
    if (start > EARLY_START_SEC) { out.start_sec = null; out.land_sec = null; dropped.push(`start ${start.toFixed(2)}`); }
  } else if (land !== null && Number.isFinite(seconds) && seconds > 0) {
    const from = land - defaultBuildSec(seconds);
    if (from > EARLY_START_SEC) { out.land_sec = null; dropped.push(`land ${land.toFixed(2)}`); }
  }
  const items = Array.isArray(cue.item_secs) ? cue.item_secs.map(finite).filter((v) => v !== null) : [];
  if (items.length && Math.min(...items) > EARLY_START_SEC) {
    out.item_secs = null; out.item_land_secs = null; dropped.push(`items from ${Math.min(...items).toFixed(2)}`);
  }
  return { cue: dropped.length ? out : cue, dropped };
}

export function applyEarlyStart({ compositionId, inputProps, fps, frames }) {
  const cue = inputProps?.spoken_cue;
  if (!cue || typeof cue !== 'object') return inputProps;
  const seconds = Number.isFinite(frames) && frames > 0 && Number.isFinite(fps) && fps > 0 ? frames / fps : NaN;
  const r = earlyCue(cue, seconds);
  if (!r.dropped.length) return inputProps;
  console.log(`[${MARK}] ${compositionId}: late spoken cue dropped (${r.dropped.join(', ')}); template rhythm from the first second`);
  return { ...inputProps, spoken_cue: r.cue };
}
