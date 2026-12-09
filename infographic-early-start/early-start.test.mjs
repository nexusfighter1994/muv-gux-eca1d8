// node early-start.test.mjs  (vf-custom:infographic-early-start-v1)
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { earlyCue, applyEarlyStart, defaultBuildSec } from './infographic-early-start.mjs';
const require = createRequire(import.meta.url);
const { patchRender, patchSpokenText } = require('./installer.cjs');
let n = 0; const t = (name, fn) => { fn(); n++; };

t('late start drops start+land, keeps label', () => {
  const r = earlyCue({ start_sec: 6.0, land_sec: 7.2, label_sec: 5.5 }, 10);
  assert.deepEqual(r.cue, { start_sec: null, land_sec: null, label_sec: 5.5 });
});
t('early start keeps cue untouched (same object)', () => {
  const c = { start_sec: 0.6, land_sec: 3.0 }; assert.equal(earlyCue(c, 8).cue, c);
});
t('boundary 1.0 s keeps cue', () => { const c = { start_sec: 1.0 }; assert.equal(earlyCue(c, 8).cue, c); });
t('late items drop item_secs + item_land_secs', () => {
  const r = earlyCue({ item_secs: [2.9, 7.1, 10.9], item_land_secs: [3.4, 7.6, 11.4] }, 12);
  assert.equal(r.cue.item_secs, null); assert.equal(r.cue.item_land_secs, null);
});
t('items with an early first value stay', () => {
  const c = { item_secs: [null, 0.8, 4.0] }; assert.equal(earlyCue(c, 8).cue, c);
});
t('land-only counter: late landing dropped, in-time landing kept', () => {
  assert.equal(earlyCue({ land_sec: 6.0 }, 8).cue.land_sec, null);   // build 2.8 s -> starts 3.2 s
  const c = { land_sec: 3.0 }; assert.equal(earlyCue(c, 8).cue, c);   // starts 0.2 s
});
t('default build length matches motion.ts', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  near(defaultBuildSec(10), 2.8); near(defaultBuildSec(3), 1.65); near(defaultBuildSec(1), 0.62);
});
t('applyEarlyStart leaves props without cue alone', () => {
  const p = { title_text: 'x' }; assert.equal(applyEarlyStart({ compositionId: 'DonutChart', inputProps: p, fps: 30, frames: 300 }), p);
});
t('applyEarlyStart returns new props with cleaned cue', () => {
  const p = { spoken_cue: { start_sec: 5 } };
  const q = applyEarlyStart({ compositionId: 'DonutChart', inputProps: p, fps: 30, frames: 300 });
  assert.notEqual(q, p); assert.equal(q.spoken_cue.start_sec, null); assert.equal(p.spoken_cue.start_sec, 5);
});
t('render.mjs patch is anchored and idempotent', () => {
  const src = 'import { applyTimelineChild } from "./timeline-semantic-cue-v2.mjs";\nX\n  inputProps = applyTimelineChild({ compositionId, inputProps, fps, frames });\nY\n';
  const once = patchRender(src); assert.equal(patchRender(once), once);
  assert.match(once, /applyEarlyStart \} from "\.\/infographic-early-start\.mjs"/);
  assert.match(once, /frames \}\);\n  inputProps = applyEarlyStart\(/);
  assert.throws(() => patchRender('nothing'), /anchor drift/);
});
t('SpokenText patch needs the heading block, is idempotent, keeps text compositions gated', () => {
  const heading = "    const { fps } = useVideoConfig();\n    X\n      root.current?.querySelectorAll('[data-vf-heading][data-vf-unspoken],[data-vf-heading] [data-vf-unspoken]')\n        .forEach((el) => el.removeAttribute('data-vf-unspoken'));\n    }, [frame, fps, words]);\n";
  const once = patchSpokenText(heading); assert.equal(patchSpokenText(once), once);
  assert.match(once, /id: vfCompositionId/);
  assert.match(once, /TextReveal\|HighlightText\|SubscribeCTA\|KineticText/);
  assert.match(once, /!root\.current\.querySelector\('\[data-vf-heading\]'\)/);
  assert.match(once, /\[frame, fps, words, vfChart\]/);
  assert.throws(() => patchSpokenText("    const { fps } = useVideoConfig();\n    React.useLayoutEffect(() => { gate.current?.(frame / fps); }, [frame, fps, words]);\n"), /run remotion-heading first/);
});
console.log(`early-start tests ok: ${n}`);
