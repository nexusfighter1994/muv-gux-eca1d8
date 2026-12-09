'use strict';
// vf-custom:infographic-early-start-v1 (2026-12-03, owner: "Manche infographics starten erst nach sekunden pause",
// "manchmal is nichtmal ne überschrift ... fixe das ganz"). Two parts:
//  1. render.mjs: infographic-early-start.mjs drops a spoken cue that would hold the chart build past 1 s
//     (hooked right after the timeline cue hook; render.mjs is outside the prebundle source hash).
//  2. utils/SpokenText.tsx: a chart WITHOUT a heading is not text-gated at all. The gate hides every label/value
//     until its words are spoken; with no title the clip showed an empty stage (e.g. an empty ring) until then.
//     Charts with a heading keep the gate (labels appear on their words). Text compositions keep it always.
// Must run AFTER remotion-heading --apply (part 2 anchors on its gate block). --prebundle rebuilds the Remotion
// prebundle (SpokenText.tsx is in src/). Usage: node installer.cjs --root <app root> [--apply] [--prebundle]
const fs = require('node:fs');
const path = require('node:path');

const MARK = 'vf-custom:infographic-early-start-v1';
const IMPORT = 'import { applyTimelineChild } from "./timeline-semantic-cue-v2.mjs";';
const IMPORT_NEW = IMPORT + '\nimport { applyEarlyStart } from "./infographic-early-start.mjs"; // ' + MARK;
const CALL = '  inputProps = applyTimelineChild({ compositionId, inputProps, fps, frames });';
const CALL_NEW = CALL + '\n  inputProps = applyEarlyStart({ compositionId, inputProps, fps, frames }); // ' + MARK;

const CONFIG = '    const { fps } = useVideoConfig();';
const CONFIG_NEW = '    const { fps, id: vfCompositionId } = useVideoConfig();\n'
  + `    // ${MARK}: text compositions keep the spoken-text gate; charts without a heading do not use it.\n`
  + '    const vfChart = !/^(TextReveal|HighlightText|SubscribeCTA|KineticText)$/.test(String(vfCompositionId));';
const HEADING_END = "        .forEach((el) => el.removeAttribute('data-vf-unspoken'));\n    }, [frame, fps, words]);";
const HEADING_END_NEW = "        .forEach((el) => el.removeAttribute('data-vf-unspoken'));\n"
  + `      // ${MARK}: a chart without a heading never opens on an empty stage.\n`
  + "      if (vfChart && root.current && !root.current.querySelector('[data-vf-heading]'))\n"
  + "        root.current.querySelectorAll('[data-vf-unspoken]').forEach((el) => el.removeAttribute('data-vf-unspoken'));\n"
  + '    }, [frame, fps, words, vfChart]);';

function once(text, anchor, what) {
  const n = text.split(anchor).length - 1;
  if (n !== 1) throw Error(`Infographic early-start anchor drift: ${what} (${n})`);
}

function patch(text, pairs, marks, file) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const t = text.replace(/\r\n/g, '\n');
  if (t.includes(MARK)) {
    if (t.split(MARK).length - 1 !== marks) throw Error(`Infographic early-start hook partial in ${file}`);
    return text;
  }
  for (const [a, , what] of pairs) once(t, a, what);
  let out = t;
  for (const [a, b] of pairs) out = out.replace(a, b);
  return out.replace(/\n/g, nl);
}

const patchRender = (text) => patch(text, [[IMPORT, IMPORT_NEW, 'timeline import'], [CALL, CALL_NEW, 'timeline call']], 2, 'render.mjs');
const patchSpokenText = (text) => patch(text, [[CONFIG, CONFIG_NEW, 'SpokenText video config'], [HEADING_END, HEADING_END_NEW, 'SpokenText heading block (run remotion-heading first)']], 2, 'SpokenText.tsx');

function files(root) {
  const base = path.join(root, 'render/remotion-engine/remotion');
  return { base, render: path.join(base, 'render.mjs'), mod: path.join(base, 'infographic-early-start.mjs'), spoken: path.join(base, 'src/utils/SpokenText.tsx') };
}

function apply(root) {
  const f = files(root);
  const out = [[f.render, patchRender(fs.readFileSync(f.render, 'utf8'))], [f.spoken, patchSpokenText(fs.readFileSync(f.spoken, 'utf8'))],
    [f.mod, fs.readFileSync(path.join(__dirname, 'infographic-early-start.mjs'), 'utf8')]];
  for (const [p, s] of out) fs.writeFileSync(p + '.early.tmp', s);
  for (const [p] of out) fs.renameSync(p + '.early.tmp', p);
  return f;
}

module.exports = { patchRender, patchSpokenText, apply, MARK };

if (require.main === module) {
  const args = process.argv.slice(2), at = args.indexOf('--root'), root = at >= 0 ? args[at + 1] : null;
  if (!root) throw Error('--root required');
  const f = files(root);
  if (args.includes('--apply')) apply(root);
  else { patchRender(fs.readFileSync(f.render, 'utf8')); patchSpokenText(fs.readFileSync(f.spoken, 'utf8')); } // check only
  if (args.includes('--prebundle')) require(path.join(__dirname, '..', 'remotion-heading', 'installer.cjs')).prebundle(root);
  console.log(JSON.stringify({ earlyStart: MARK, applied: args.includes('--apply'), prebundled: args.includes('--prebundle') }));
}
