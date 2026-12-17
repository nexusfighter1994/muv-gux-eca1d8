'use strict';
// vf-custom:chart-values-never-gated-v1 (2026-12-17, owner: "1st it gets show in the graph then suddenly it just gets
// hidden ... bei infographic ein fehler"). A chart value (NumberText: bar, funnel, ring, line end, parts) counts up
// with its shape. The spoken-text gate re-matches a label whenever its text changes: the counting values (11 %, 25 %,
// 38 % ...) are never said, so they showed; the landed value (40 %) is said seconds later, so it was hidden again until
// its word. Seen in 74abdfd4 chunk 41: 40 % / 60 % counted up, then only "%" stood there from ~2 s to ~6 s.
// Fix: NumberText's outer span is marked data-vf-count (Stage.tsx); for charts the gate pass un-gates it and its parts
// after every frame (SpokenText.tsx), like headings. Text compositions (TextReveal, HighlightText, SubscribeCTA) keep
// the gate. A value now follows its chart's own motion, which the owner accepted on 03.12. ("so lassen").
// Must run AFTER remotion-heading and infographic-early-start (anchors on the early-start block, uses vfChart).
// Usage: node installer.cjs --root <app root> [--apply] [--prebundle]
const fs = require('node:fs');
const path = require('node:path');

const MARK = 'vf-custom:chart-values-never-gated-v1';
const STAGE = '    <span\n      style={{\n        display: "inline-flex",';
const STAGE_NEW = '    <span\n      data-vf-count=""\n      style={{\n        display: "inline-flex",';
const SPOKEN = "        root.current.querySelectorAll('[data-vf-unspoken]').forEach((el) => el.removeAttribute('data-vf-unspoken'));\n"
  + '    }, [frame, fps, words, vfChart]);';
const SPOKEN_NEW = "        root.current.querySelectorAll('[data-vf-unspoken]').forEach((el) => el.removeAttribute('data-vf-unspoken'));\n"
  + `      // ${MARK}: a chart value counts up with its shape; gated, it vanished on landing until its word.\n`
  + "      if (vfChart) root.current?.querySelectorAll('[data-vf-count][data-vf-unspoken],[data-vf-count] [data-vf-unspoken]')\n"
  + "        .forEach((el) => el.removeAttribute('data-vf-unspoken'));\n"
  + '    }, [frame, fps, words, vfChart]);';

function once(text, anchor, what) {
  const n = text.split(anchor).length - 1;
  if (n !== 1) throw Error(`Chart value anchor drift: ${what} (${n})`);
}

function patchWith(text, anchor, replacement, done, count, what) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const t = text.replace(/\r\n/g, '\n');
  if (t.includes(done)) {
    if (t.split(done).length - 1 !== count) throw Error(`Chart value patch partial in ${what}`);
    return text;
  }
  once(t, anchor, what);
  return t.replace(anchor, replacement).replace(/\n/g, nl);
}

const patchStage = (text) => patchWith(text, STAGE, STAGE_NEW, 'data-vf-count=""', 1, 'Stage.tsx NumberText');
const patchSpokenText = (text) => patchWith(text, SPOKEN, SPOKEN_NEW, MARK, 1, 'SpokenText.tsx early-start block (run remotion-heading and infographic-early-start first)');

function files(root) {
  const base = path.join(root, 'render/remotion-engine/remotion');
  return { base, stage: path.join(base, 'src/infographic/Stage.tsx'), spoken: path.join(base, 'src/utils/SpokenText.tsx') };
}

function apply(root) {
  const f = files(root);
  const out = [[f.stage, patchStage(fs.readFileSync(f.stage, 'utf8'))], [f.spoken, patchSpokenText(fs.readFileSync(f.spoken, 'utf8'))]];
  for (const [p, s] of out) fs.writeFileSync(p + '.count.tmp', s);
  for (const [p] of out) fs.renameSync(p + '.count.tmp', p);
  return f;
}

module.exports = { patchStage, patchSpokenText, apply, MARK };

if (require.main === module) {
  const args = process.argv.slice(2), at = args.indexOf('--root'), root = at >= 0 ? args[at + 1] : null;
  if (!root) throw Error('--root required');
  const f = files(root);
  if (args.includes('--apply')) apply(root);
  else { patchStage(fs.readFileSync(f.stage, 'utf8')); patchSpokenText(fs.readFileSync(f.spoken, 'utf8')); } // check only
  if (args.includes('--prebundle')) require(path.join(__dirname, '..', 'remotion-heading', 'installer.cjs')).prebundle(root);
  console.log(JSON.stringify({ chartValues: MARK, applied: args.includes('--apply'), prebundled: args.includes('--prebundle') }));
}
