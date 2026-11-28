'use strict';
// Thumbnail guard (2026-11-23). Owner: "beim thumbnails einen waechter einbauen der nach ki fehlern sowie auch
// abgeschnittenen texten sucht und diese automatisch korrigiert ... Einfach nen llm vision call machen der nach sowas
// sucht und nur das behebt."
//
// After a thumbnail variant is finished (including the app's own validator round) one vision call looks for three
// defect kinds only: cut-off headline text, wrong/garbled headline text, clear AI rendering errors. Then:
//   1. cut text at the top/bottom edge: the app centre-crops the 3:2 image to 16:9 and throws the strips away; the
//      crop wrapper keeps the uncropped image, so the guard first tries the crop window at the other position (free,
//      the picture itself is untouched),
//   2. otherwise up to maxEdits image edits ("fix only these defects, keep everything else"), by default only on the
//      free CLI-proxy route (paidFallback false = never a billed image call),
//   3. every candidate is checked again and only kept when it has fewer defects than the current best.
// The finished file is replaced in place; the original stays next to the work files (thumb-guard-<label>-orig.jpg).
// Hot knob /data/runtime/vf-thumbnail-guard.json, read on every thumbnail. Any error keeps the app's own thumbnail.

const fs = require('node:fs');
const path = require('node:path');

const KNOB = '/data/runtime/vf-thumbnail-guard.json';
const DEFAULTS = Object.freeze({ enabled: true, maxEdits: 2, cropShift: true, paidFallback: false, confirm: true, role: 'thumbnailRanker', budgetSec: 900 });
const KINDS = new Set(['cut_text', 'text_error', 'ai_error']);
const EDGES = new Set(['top', 'bottom', 'left', 'right']);
const RATIO = 16 / 9;

function readKnob(file = KNOB, read = f => fs.readFileSync(f, 'utf8')) {
  let raw;
  try { raw = JSON.parse(read(file)); } catch { return { ...DEFAULTS }; }
  const out = { ...DEFAULTS };
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw?.cropShift === 'boolean') out.cropShift = raw.cropShift;
  if (typeof raw?.paidFallback === 'boolean') out.paidFallback = raw.paidFallback;
  if (typeof raw?.confirm === 'boolean') out.confirm = raw.confirm;
  if (Number.isInteger(raw?.maxEdits) && raw.maxEdits >= 0 && raw.maxEdits <= 4) out.maxEdits = raw.maxEdits;
  if (Number.isFinite(raw?.budgetSec) && raw.budgetSec >= 60 && raw.budgetSec <= 3600) out.budgetSec = raw.budgetSec;
  if (typeof raw?.role === 'string' && /^[A-Za-z]{3,40}$/.test(raw.role)) out.role = raw.role;
  return out;
}

const CHECK_SYSTEM = `You inspect ONE finished YouTube thumbnail for three kinds of defects ONLY. Look at the full-resolution image closely, edge by edge.

1. cut_text: a letter of the headline/overlay text is cut by the image border, or covered by another element, so a word is not completely visible. Text that is complete but close to the edge is NOT a defect. Writing that belongs to objects in the scene (signs, plates, logos, labels) running out of frame is NOT a defect. People or objects cut by the border are NOT defects.
2. text_error: the headline/overlay text is misspelled, has gibberish, malformed, doubled or missing letters, mixes languages, or differs from EXPECTED_TEXT when it is given (ignore case, line breaks and punctuation spacing).
3. ai_error: a clear AI rendering mistake that a viewer notices on a phone: extra, missing or fused fingers, a deformed hand, a distorted or duplicated face, mismatched eyes, extra or missing limbs, melted or merged objects, impossible anatomy, a man-made object that is visibly broken (a wheel that is not round, a warped logo), or fake garbled writing on an object that draws the eye.

Ignore everything else: style, taste, composition, click appeal, scientific accuracy, deliberate artistic choices, tiny background details. Report a defect only when you are sure about it.

Return ONLY JSON: {"defects":[{"kind":"cut_text|text_error|ai_error","edge":"top|bottom|left|right|null","where":"<short position>","what":"<=15 words","fix":"<=25 words, a precise instruction for a minimal edit that fixes only this"}]}
"edge" is the image border that cuts the text (cut_text only), otherwise null. No defects: {"defects":[]}`;

function checkUser({ overlayText = null, title = null } = {}) {
  const lines = ['Inspect the attached thumbnail.'];
  if (overlayText) lines.push(`EXPECTED_TEXT (the headline text that should appear on the image): "${String(overlayText).slice(0, 200)}"`);
  if (title) lines.push(`Video title (context only, not on the image): "${String(title).slice(0, 200)}"`);
  return lines.join('\n');
}

function parseCheck(text) {
  const s = String(text ?? '').replace(/```(?:json)?/gi, '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  let j;
  try { j = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  if (!Array.isArray(j?.defects)) return null;
  const defects = j.defects.filter(d => d && KINDS.has(d.kind)).slice(0, 8).map(d => ({
    kind: d.kind,
    edge: d.kind === 'cut_text' && EDGES.has(d.edge) ? d.edge : null,
    where: String(d.where ?? '').slice(0, 80),
    what: String(d.what ?? '').slice(0, 160),
    fix: String(d.fix ?? '').slice(0, 240),
  }));
  return { defects };
}

function editPrompt(defects, overlayText = null) {
  const list = defects.map((d, i) => `${i + 1}. ${d.what || d.kind}${d.where ? ` (${d.where})` : ''} -> ${d.fix || 'fix it'}`).join('\n');
  const parts = [
    'Edit the attached thumbnail image. Fix ONLY the defects listed below and change nothing else.',
    `Defects to fix:\n${list}`,
    'Keep everything else exactly as it is: the same composition and framing, the same subject, faces, poses, colours, lighting, background and style, and the same headline text with the same words, font, size, colour and position.',
  ];
  if (overlayText) parts.push(`The headline text must read exactly: "${String(overlayText).slice(0, 200)}".`);
  if (defects.some(d => d.kind === 'cut_text')) parts.push('Every letter of the headline text must be fully inside the image with a clear margin from all edges; move or shrink the text slightly if that is needed.');
  return parts.join('\n\n');
}

// Crop window of the target ratio inside a width x height image, moved to the requested edge.
function cropBox({ width, height, edge, ratio = RATIO }) {
  if (!(width > 1 && height > 1)) return null;
  const r = width / height;
  if (Math.abs(r - ratio) / ratio <= 0.02) return null;
  if (r < ratio) {
    if (edge !== 'top' && edge !== 'bottom') return null;
    const h = Math.round(width / ratio / 2) * 2;
    return { w: width, h, x: 0, y: edge === 'top' ? 0 : height - h };
  }
  if (edge !== 'left' && edge !== 'right') return null;
  const w = Math.round(height * ratio / 2) * 2;
  return { w, h: height, x: edge === 'left' ? 0 : width - w, y: 0 };
}

function uncroppedPathOf(file) {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}.uncropped${ext}`);
}

function sameBytes(a, b) {
  try {
    const x = fs.statSync(a); const y = fs.statSync(b);
    if (x.size !== y.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch { return false; }
}

function newStats() {
  return { checked: 0, clean: 0, flagged: 0, unconfirmed: 0, fixedCrop: 0, fixedEdit: 0, improved: 0, kept: 0, checkFailed: 0, editFailed: 0, editsTried: 0, errors: 0, off: 0, last: [] };
}

// 23.11. 17:28Z: the first check reported "'METTERN' has an extra T" on a thumbnail that reads METERN, and an edit
// ran for nothing. A defect is acted on only when a second, independent check of the same image finds the same kind
// (and, for cut text, the same edge). Unconfirmed findings are reported and the image is left alone.
function confirmedDefects(first, second) {
  if (!first || !second) return [];
  return first.filter(d => second.some(s => s.kind === d.kind && (d.kind !== 'cut_text' || !d.edge || !s.edge || s.edge === d.edge)));
}

function createThumbnailGuard(native = {}) {
  const settings = native.settings || (() => readKnob());
  const now = native.now || (() => Date.now());
  const stats = native.stats || newStats();
  const remember = entry => { stats.last.push({ at: new Date(now()).toISOString(), ...entry }); if (stats.last.length > 30) stats.last.shift(); };

  async function check(file, ctx, cfg) {
    try {
      const text = await native.check({ file, role: cfg.role, system: CHECK_SYSTEM, user: checkUser(ctx), jobId: ctx.jobId });
      return parseCheck(text);
    } catch (e) {
      if (e?.pauseRun === true) throw e;
      return null;
    }
  }

  // The work file the final thumbnail was copied from (the app copies it byte for byte).
  function sourceWorkFile(finalPath, workDir, label) {
    for (const name of [`thumb-work-${label}-edit.jpg`, `thumb-work-${label}.jpg`]) {
      const p = path.join(workDir, name);
      if (sameBytes(p, finalPath)) return p;
    }
    return null;
  }

  async function tryCropShift(best, ctx, cfg) {
    const cut = best.defects.filter(d => d.kind === 'cut_text');
    if (!cfg.cropShift || cut.length === 0 || cut.length !== best.defects.length) return null;
    const edges = new Set(cut.map(d => d.edge));
    if (edges.size !== 1 || edges.has(null)) return null;
    const edge = [...edges][0];
    const work = sourceWorkFile(ctx.finalPath, ctx.workDir, ctx.label);
    const src = work && uncroppedPathOf(work);
    if (!src || !fs.existsSync(src)) return null;
    const dim = await native.probe(src);
    const box = cropBox({ width: dim?.width, height: dim?.height, edge });
    if (!box) return null;
    const out = path.join(ctx.workDir, `thumb-guard-${ctx.label}-crop.jpg`);
    await native.ffmpeg(['-y', '-i', src, '-vf', `crop=${box.w}:${box.h}:${box.x}:${box.y}`, '-frames:v', '1', '-q:v', '2', out]);
    if (!fs.existsSync(out)) return null;
    const res = await check(out, ctx, cfg);
    return res ? { path: out, defects: res.defects, via: `crop ${edge}` } : null;
  }

  async function run(ctx) {
    const cfg = settings();
    if (!cfg.enabled) { stats.off += 1; return { status: 'off' }; }
    const started = now();
    const say = (message, data = {}, level = 'info') => {
      try { ctx.emit?.({ ...(level !== 'info' ? { level } : {}), step: 'thumbnails', message: `Thumbnail guard ${ctx.label}: ${message}`, data: { guard: true, ...data } }); } catch { /* events are best effort */ }
    };
    stats.checked += 1;
    const first = await check(ctx.finalPath, ctx, cfg);
    if (!first) { stats.checkFailed += 1; say('check call failed, keeping the thumbnail as it is', {}, 'warn'); remember({ label: ctx.label, status: 'check failed' }); return { status: 'check failed' }; }
    if (first.defects.length === 0) { stats.clean += 1; remember({ label: ctx.label, status: 'clean' }); return { status: 'clean' }; }
    const summary = first.defects.map(d => `${d.kind}${d.edge ? `@${d.edge}` : ''}: ${d.what}`).join('; ');
    if (cfg.confirm !== false) {
      const second = await check(ctx.finalPath, ctx, cfg);
      const kept = confirmedDefects(first.defects, second && second.defects);
      if (kept.length === 0) {
        stats.unconfirmed += 1;
        say(`first check reported ${summary}; a second check did not confirm it, thumbnail left as it is`, { defects: first.defects, confirmed: false });
        remember({ label: ctx.label, status: 'unconfirmed', defects: first.defects.length });
        return { status: 'unconfirmed', defects: first.defects };
      }
      first.defects = kept;
    }
    stats.flagged += 1;
    say(`found ${first.defects.length} defect(s) - ${first.defects.map(d => `${d.kind}${d.edge ? `@${d.edge}` : ''}: ${d.what}`).join('; ')}`, { defects: first.defects });
    let best = { path: ctx.finalPath, defects: first.defects, via: 'original' };

    const shifted = await tryCropShift(best, ctx, cfg).catch(e => { if (e?.pauseRun === true) throw e; return null; });
    if (shifted && shifted.defects.length < best.defects.length) best = shifted;

    for (let round = 1; best.defects.length > 0 && round <= cfg.maxEdits; round += 1) {
      if (now() - started > cfg.budgetSec * 1000) { say(`time budget of ${cfg.budgetSec}s used up, no further edit`); break; }
      const target = path.join(ctx.workDir, `thumb-guard-${ctx.label}-edit${round}.jpg`);
      const prompt = editPrompt(best.defects, ctx.overlayText);
      stats.editsTried += 1;
      let made = null;
      try {
        made = await native.editFree({ prompt, ref: best.path, target, jobId: ctx.jobId, emit: ctx.emit });
        if (!made && cfg.paidFallback && typeof native.editPaid === 'function') {
          made = (await native.editPaid({ prompt, ref: best.path, target, jobId: ctx.jobId, emit: ctx.emit, deps: ctx.deps }))?.targetPath || target;
        }
      } catch (e) {
        if (e?.pauseRun === true) throw e;
        made = null;
      }
      const out = typeof made === 'string' ? made : target;
      if (!made || !fs.existsSync(out)) { stats.editFailed += 1; say(`edit round ${round} delivered no image${cfg.paidFallback ? '' : ' (free route only)'}`, {}, 'warn'); break; }
      const res = await check(out, ctx, cfg);
      if (res && res.defects.length < best.defects.length) best = { path: out, defects: res.defects, via: `edit ${round}` };
      else if (!res) break;
    }

    if (best.path === ctx.finalPath) {
      stats.kept += 1;
      say('no candidate was better, keeping the original');
      remember({ label: ctx.label, status: 'kept', defects: first.defects.length });
      return { status: 'kept', defects: first.defects };
    }
    const orig = path.join(ctx.workDir, `thumb-guard-${ctx.label}-orig.jpg`);
    fs.copyFileSync(ctx.finalPath, orig);
    fs.copyFileSync(best.path, ctx.finalPath);
    if (best.defects.length === 0) { if (best.via.startsWith('crop')) stats.fixedCrop += 1; else stats.fixedEdit += 1; } else stats.improved += 1;
    say(`${best.defects.length === 0 ? 'fixed' : `improved (${first.defects.length} -> ${best.defects.length} defects)`} via ${best.via}; original kept as ${path.basename(orig)}`, { via: best.via, left: best.defects });
    remember({ label: ctx.label, status: best.defects.length === 0 ? 'fixed' : 'improved', via: best.via, before: first.defects.length, after: best.defects.length });
    return { status: best.defects.length === 0 ? 'fixed' : 'improved', via: best.via, defects: best.defects };
  }

  // Wrap of the app's per-variant generator: run it, then guard the finished file. The result object is not changed.
  function wrapVariant(original) {
    if (typeof original !== 'function' || original.__vfThumbGuard) return original;
    const wrapped = async function vfThumbnailGuardVariant(args) {
      const result = await original(args);
      if (!result || typeof result.path !== 'string' || !fs.existsSync(result.path)) return result;
      try {
        const v = args?.variant || {};
        const label = `${v.variant_type || 'variant'}-${v.variant_id ?? '0'}`;
        const workDir = args?.outDir || native.binDir(args?.slug);
        await run({ jobId: args?.jobId, label, finalPath: result.path, workDir, overlayText: result.overlayText || v.overlay_text || null,
          title: result.title || null, emit: args?.emit, deps: args?.deps });
      } catch (e) {
        if (e?.pauseRun === true) throw e;
        stats.errors += 1;
        remember({ status: 'error', error: String(e?.message || e).slice(0, 200) });
      }
      return result;
    };
    wrapped.__vfThumbGuard = true;
    return wrapped;
  }

  // Wrap of the app's 16:9 centre crop: keep the uncropped image of thumbnail work files for the crop shift.
  function wrapCrop(original) {
    if (typeof original !== 'function' || original.__vfThumbGuard) return original;
    const wrapped = async function vfThumbnailGuardCrop(file, ...rest) {
      try {
        if (typeof file === 'string' && /^thumb-(work|guard)-/.test(path.basename(file)) && settings().cropShift) fs.copyFileSync(file, uncroppedPathOf(file));
      } catch { /* the copy is optional */ }
      return original(file, ...rest);
    };
    wrapped.__vfThumbGuard = true;
    return wrapped;
  }

  return { run, wrapVariant, wrapCrop, stats };
}

module.exports = { DEFAULTS, KNOB, CHECK_SYSTEM, readKnob, checkUser, parseCheck, editPrompt, cropBox, uncroppedPathOf, newStats, confirmedDefects, createThumbnailGuard };
