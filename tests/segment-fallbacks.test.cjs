'use strict';
// Run: node --test segment-fallbacks.test.cjs   (module looked up in ../node/ or next to this file; VF_FALLBACKS overrides)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fallbacks = require([process.env.VF_FALLBACKS, path.join(__dirname, '..', 'node', 'segment-fallbacks.cjs'), path.join(__dirname, 'segment-fallbacks.cjs')].find(p => p && fs.existsSync(p)));

// The stock table of image 2026.11.27.14, copied from the bundle.
const stock = () => Object.freeze({
  source_clip: Object.freeze(['b_roll_video', 'b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  b_roll_video_audio: Object.freeze(['b_roll_video', 'b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  b_roll_video: Object.freeze(['b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  b_roll_image: Object.freeze(['custom_animation', 'infographic_2d', 'safe_visual']),
  composite_video: Object.freeze(['composite_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  composite_image: Object.freeze(['custom_animation', 'infographic_2d', 'safe_visual']),
  text_overlay: Object.freeze(['custom_animation', 'infographic_2d', 'safe_visual']),
  map_3d: Object.freeze(['custom_animation', 'infographic_2d', 'safe_visual']),
  custom_animation: Object.freeze(['infographic_2d', 'safe_visual']),
  ebook_promo: Object.freeze(['safe_visual']),
  canvas_beat: Object.freeze(['composite_image', 'safe_visual']),
  infographic_2d: Object.freeze(['safe_visual']),
  safe_visual: Object.freeze([]),
  main_talking_head: Object.freeze(['b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  reaction_cam: Object.freeze(['b_roll_video', 'b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
  split_screen: Object.freeze(['b_roll_image', 'custom_animation', 'infographic_2d', 'safe_visual']),
});
const VISUAL = ['b_roll_image', 'custom_animation', 'composite_image', 'composite_video', 'text_overlay', 'map_3d', 'infographic_2d', 'b_roll_video', 'b_roll_video_audio', 'source_clip'];
const KEPT = ['ebook_promo', 'canvas_beat', 'safe_visual', 'main_talking_head', 'reaction_cam', 'split_screen'];

// The dispatcher builds its path like this and throws on a repeated type.
const pathOf = (table, type, hasFigure) => [type, ...(table[type] || [])].filter(step => hasFigure || type === 'infographic_2d' || step !== 'infographic_2d');

test('no visual type can end as a text card any more', () => {
  const next = fallbacks.patchFallbacks(stock());
  for (const type of VISUAL) assert.ok(!next[type].includes('safe_visual'), `${type}: ${next[type].join(' > ')}`);
});

test('the chains: image step for animations first, a clip as the last step', () => {
  const next = fallbacks.patchFallbacks(stock());
  assert.deepEqual(next.b_roll_image, ['custom_animation', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.custom_animation, ['b_roll_image', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.composite_image, ['custom_animation', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.composite_video, ['composite_image', 'custom_animation', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.text_overlay, ['custom_animation', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.map_3d, ['custom_animation', 'infographic_2d', 'b_roll_video']);
  assert.deepEqual(next.infographic_2d, ['b_roll_video']);
  assert.deepEqual(next.b_roll_video, ['b_roll_image', 'custom_animation', 'infographic_2d']);
  assert.deepEqual(next.b_roll_video_audio, ['b_roll_video', 'b_roll_image', 'custom_animation', 'infographic_2d']);
  assert.deepEqual(next.source_clip, ['b_roll_video', 'b_roll_image', 'custom_animation', 'infographic_2d']);
});

test('avatar scenes, promos, canvas beats and the card itself keep their stock chains', () => {
  const before = stock(), next = fallbacks.patchFallbacks(before);
  for (const type of KEPT) assert.deepEqual(next[type], before[type], type);
});

test('no path of the dispatcher repeats a type, with and without a figure in the segment', () => {
  for (const options of [{}, { clipBeforeCard: false }, { noCard: false }, { clipBeforeCard: false, noCard: false }]) {
    const next = fallbacks.patchFallbacks(stock(), options);
    for (const type of Object.keys(next)) {
      for (const hasFigure of [true, false]) {
        const steps = pathOf(next, type, hasFigure);
        assert.equal(new Set(steps).size, steps.length, `${type} figure=${hasFigure}: ${steps.join(' > ')}`);
      }
    }
  }
});

test('a segment without a figure ends at the clip after image and animation failed', () => {
  const next = fallbacks.patchFallbacks(stock());
  assert.deepEqual(pathOf(next, 'b_roll_image', false), ['b_roll_image', 'custom_animation', 'b_roll_video']);
  assert.deepEqual(pathOf(next, 'custom_animation', false), ['custom_animation', 'b_roll_image', 'b_roll_video']);
  assert.deepEqual(pathOf(next, 'b_roll_video', false), ['b_roll_video', 'b_roll_image', 'custom_animation']);
});

test('the table and its chains are frozen and the input is not changed', () => {
  const before = stock(), copy = JSON.stringify(before), next = fallbacks.patchFallbacks(before);
  assert.equal(JSON.stringify(before), copy);
  assert.ok(Object.isFrozen(next));
  for (const chain of Object.values(next)) assert.ok(Object.isFrozen(chain));
});

test('patching twice changes nothing more', () => {
  const once = fallbacks.patchFallbacks(stock());
  assert.deepEqual(fallbacks.patchFallbacks(once), once);
});

test('switch noCard off: the card stays last, the clip comes right before it', () => {
  const next = fallbacks.patchFallbacks(stock(), { noCard: false });
  assert.deepEqual(next.b_roll_image, ['custom_animation', 'infographic_2d', 'b_roll_video', 'safe_visual']);
  assert.deepEqual(next.custom_animation, ['b_roll_image', 'infographic_2d', 'b_roll_video', 'safe_visual']);
  assert.deepEqual(next.infographic_2d, ['b_roll_video', 'safe_visual']);
  assert.deepEqual(next.b_roll_video, stock().b_roll_video);
});

test('switch the clip off: no clip step, and still no card', () => {
  const next = fallbacks.patchFallbacks(stock(), { clipBeforeCard: false });
  assert.deepEqual(next.b_roll_image, ['custom_animation', 'infographic_2d']);
  assert.deepEqual(next.custom_animation, ['b_roll_image', 'infographic_2d']);
  assert.deepEqual(next.infographic_2d, []);
});

test('both switches off: only the image step of a custom animation is added', () => {
  const before = stock(), next = fallbacks.patchFallbacks(before, { clipBeforeCard: false, noCard: false });
  assert.deepEqual(next.custom_animation, ['b_roll_image', 'infographic_2d', 'safe_visual']);
  for (const type of Object.keys(before)) if (type !== 'custom_animation') assert.deepEqual(next[type], before[type], type);
});

test('the switch file: missing or broken means both on', () => {
  const on = { clipBeforeCard: true, noCard: true };
  assert.deepEqual(fallbacks.readKnob('/x', () => { throw new Error('ENOENT'); }), on);
  for (const text of ['not json', '{}', 'null', '{"enabled": true, "noCard": true}']) assert.deepEqual(fallbacks.readKnob('/x', () => text), on, text);
  assert.deepEqual(fallbacks.readKnob('/x', () => '{"enabled": false}'), { clipBeforeCard: false, noCard: true });
  assert.deepEqual(fallbacks.readKnob('/x', () => '{"noCard": false}'), { clipBeforeCard: true, noCard: false });
});

test('a table that is no object, or a missing type, does not throw', () => {
  assert.equal(fallbacks.patchFallbacks(null), null);
  assert.equal(fallbacks.patchFallbacks('x'), null);
  const next = fallbacks.patchFallbacks({ b_roll_image: Object.freeze(['safe_visual']) });
  assert.deepEqual(next.b_roll_image, ['b_roll_video']);
  assert.equal(next.custom_animation, undefined);
});

test('a chain that does not end in the card gets no clip', () => {
  const next = fallbacks.patchFallbacks({ b_roll_image: Object.freeze(['custom_animation']), map_3d: Object.freeze([]) });
  assert.deepEqual(next.b_roll_image, ['custom_animation']);
  assert.deepEqual(next.map_3d, []);
});
