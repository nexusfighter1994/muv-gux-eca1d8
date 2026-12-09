'use strict';
// vf-custom:segment-fallbacks-v2
// Fallback chains of the segment renderer (stock table FALLBACK_PATHS in the bundle).
//
// 1) A failed custom animation becomes a b-roll image before anything else (since 2026-10).
// 2) 2026-11-30, owner: "Textkarten ... das darf nicht sein". Every chain that would end in safe_visual
//    (a dark card that only shows the spoken sentence) gets a b-roll video clip as one more step. On
//    2026-11-30 the cards came in hundreds because the web image search and the AI image route failed
//    together; a clip from the footage library needs neither.
// 3) Same day, owner: "Statt safe visuals sollte das video pausieren." The card is taken OUT of the chains
//    of all visual types. When every step of a chain fails, the dispatcher now answers "failed" instead of
//    rendering a card, and no-card-guard.cjs runs the whole chain again and finally pauses the video.
//    Avatar scenes, e-book promos, canvas beats and planned safe_visual segments keep their stock chains.
//
// infographic_2d stays where it is. The stock dispatcher removes it from a chain when the segment has no
// figure, because every infographic template is a counter or a chart. So it cannot be the general last
// resort; where a figure exists it still comes before the clip.
//
// Switch, read when the table is installed (API start): /data/runtime/vf-fallback-video.json
//   {"enabled": false}  chains without the clip step      {"noCard": false}  the card stays the last step
const fs = require('node:fs');

const KNOB = '/data/runtime/vf-fallback-video.json';
const CARD = 'safe_visual';
const CLIP = 'b_roll_video';
const FIRST = Object.freeze({ custom_animation: Object.freeze(['b_roll_image']) });
// Types that are not footage themselves: they get the clip as their last visual step.
const CLIP_LAST = Object.freeze([
  'b_roll_image', 'custom_animation', 'composite_image', 'composite_video', 'text_overlay', 'map_3d', 'infographic_2d',
]);
// Types that must never end as a card.
const NO_CARD = Object.freeze([...CLIP_LAST, 'b_roll_video', 'b_roll_video_audio', 'source_clip']);

function readKnob(file = KNOB, read = fs.readFileSync) {
  try {
    const raw = JSON.parse(read(file, 'utf8'));
    return { clipBeforeCard: !(raw && raw.enabled === false), noCard: !(raw && raw.noCard === false) };
  } catch {
    return { clipBeforeCard: true, noCard: true };
  }
}

function withClipBeforeCard(chain) {
  if (!Array.isArray(chain) || chain.includes(CLIP) || chain[chain.length - 1] !== CARD) return null;
  return Object.freeze([...chain.slice(0, -1), CLIP, CARD]);
}

function withoutCard(chain) {
  if (!Array.isArray(chain) || !chain.includes(CARD)) return null;
  return Object.freeze(chain.filter(step => step !== CARD));
}

function patchFallbacks(map, options = {}) {
  if (!map || typeof map !== 'object') return null;
  const next = { ...map };
  for (const [type, first] of Object.entries(FIRST)) {
    const chain = Array.isArray(map[type]) ? [...map[type]] : null;
    if (!chain) continue;
    const head = first.filter(t => t !== type && !chain.includes(t));
    next[type] = Object.freeze([...head, ...chain]);
  }
  if (options.clipBeforeCard !== false) {
    for (const type of CLIP_LAST) {
      const chain = withClipBeforeCard(next[type]);
      if (chain) next[type] = chain;
    }
  }
  if (options.noCard !== false) {
    for (const type of NO_CARD) {
      const chain = withoutCard(next[type]);
      if (chain) next[type] = chain;
    }
  }
  return Object.freeze(next);
}

module.exports = { KNOB, CARD, CLIP, FIRST, CLIP_LAST, NO_CARD, readKnob, withClipBeforeCard, withoutCard, patchFallbacks };
