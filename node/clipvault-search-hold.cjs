'use strict';
// clipvault-search-hold-v1 (2026-12-16, owner: "Wieso haben wir in letzter Zeit so viel B-Roll-Video-Fallbacks?" /
// "Ja schau mal").
// The bundle pauses ALL YouTube footage searches after 3 consecutive ClipVault search timeouts
// (VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD, default 3) for 90 s, then lets ONE probe search through and refuses every
// other search until that probe has finished. Refused searches count as "no results": the segment falls back to a
// picture at once ("0 scored ... ClipVault is not answering searches"). ClipVault was not down, only slow (searches
// of 3 min during YouTube anti-bot waves), so each probe took minutes: on 16.12. 01:50-02:25Z VidForge sent 0-2
// searches per minute instead of 10-38, and the video in its search phase lost 288 b-roll clips to pictures in that
// window (15.12. 22Z: 232, 16.12. 03-04Z: 146). b-roll video fallbacks rose from 12-18 % per day to 32-48 %.
// Threshold 0 switches the pause off (the bundle: `if (n <= 0 ...) return false`): a slow search just takes longer,
// the clipvault_search lane (25) still bounds the load, and ClipVault keeps its own retries.
// Set here at API start unless the environment already sets it. Back: env VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD=3.
const VERSION = 'clipvault-search-hold-v1';
const NAME = 'VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD';
const DEFAULT = '0';
function apply(env = process.env) {
  const current = env[NAME];
  if (current != null && String(current).trim() !== '') return { version: VERSION, name: NAME, value: String(current), source: 'environment' };
  env[NAME] = DEFAULT;
  return { version: VERSION, name: NAME, value: DEFAULT, source: 'clipvault-search-hold.cjs' };
}
module.exports = { VERSION, NAME, DEFAULT, apply };
