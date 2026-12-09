'use strict';
// Thumbnail directions (2026-12-04). Owner: "bei unseren videos wo wir die thumbnails generieren noch einen
// zusaetzlichen eingabe machen wo wir das thumbnail vorher schon directions geben koennen ... thumbnail text nach
// vorgabe ... generiert das als thumbnails 1 ... Nutzt aber trotzdem die referenz und auch das bild was er sich
// ueberlegt ... zusaetzlich eingabe ... welche wir schon beim video queuen eintragen koennen".
//
// A queue payload may carry `thumbnailDirections` (free text; the Create form field of ui/vf-thumb-directions.js or
// the API). The app's thumbnail set generator is wrapped (thumbnail-directions-install.py): after the app's own
// writer has produced its packages, package 1 (reference clone / title only) is rewritten once so that it follows
// the directions. The reference thumbnail and the writer's picture idea stay; the other packages are untouched.
// That thumbnail is then kept as number 1 (main thumbnail) after the app's ranking.
// Any failure keeps the app's own packages; the directions are then appended to the image prompt as they are.
// Knob /data/runtime/vf-thumbnail-directions.json {enabled, pinFirst, maxChars, role}, read per thumbnail set.
const fs = require('node:fs');

const VERSION = 1;
const KNOB = '/data/runtime/vf-thumbnail-directions.json';
const DEFAULTS = Object.freeze({ enabled: true, pinFirst: true, maxChars: 2000, role: 'thumbnailPromptWriter', retries: 2 });
const FIRST_TYPES = new Set(['reference_clone', 'title_only']);
const TEXT_CLAUSE = '\n\nThe thumbnail text is exactly "';
const TEXT_CLAUSE_END = '" — spell it letter for letter, including every accent and umlaut, and add no other headline text.';
const NO_REFERENCE_END = ' 16:9 YouTube thumbnail, high contrast; the quoted overlay is the only readable lettering added to the picture.';

const SYSTEM = `You revise ONE YouTube thumbnail package so that it follows the channel owner's directions for this video.

You get JSON with:
- "owner_directions": free text in any language, written by the channel owner for THIS thumbnail;
- "package": the current package (title, hook, overlay_text = the words on the thumbnail, image_prompt = the full image-generation prompt);
- "has_reference": true when a reference thumbnail image is handed to the image model as the layout and style to follow;
- "video_title" and "output_language".

Rules:
1. The owner's directions win over everything else in the package. Follow them literally: wording, colours, text placement, background, what to show, what to leave out.
2. If the directions give the thumbnail text (in quotes, or after words such as "Text", "soll stehen", "should say"), "overlay_text" is EXACTLY that text: the same words in the same order with the same spelling and the same upper and lower case. Do not translate, shorten, extend or improve it, also when it is longer than usual. If the directions give no text, return the current overlay_text unchanged.
3. Keep everything the directions do not touch: the picture idea of the package (subject, moment, scene) and, when has_reference is true, the layout and style of the reference thumbnail. Only where a direction contradicts them, the direction wins (for example "plain white text" replaces the reference's text styling, "on a plain white background" replaces the reference's background behind the text).
4. "image_prompt": rewrite the current image_prompt into one complete image-generation prompt that contains the directed changes at the place where the old wording stood. Do not just add a note at the end. Wherever the prompt names the thumbnail text, quote it exactly as in overlay_text. No other readable text in the picture unless the directions ask for it. Keep 16:9.
5. "applied": one short English sentence that says what you changed.

Return only JSON: {"overlay_text": "...", "image_prompt": "...", "applied": "..."}`;

const SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: { overlay_text: { type: 'string' }, image_prompt: { type: 'string' }, applied: { type: 'string' } },
});

function newStats() {
  return { sets: 0, withDirections: 0, rewritten: 0, appended: 0, failed: 0, pinned: 0, last: null };
}

function readKnob(file = KNOB) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
  const cfg = { ...DEFAULTS };
  if (raw && typeof raw === 'object') {
    if (raw.enabled === false) cfg.enabled = false;
    if (raw.pinFirst === false) cfg.pinFirst = false;
    if (Number.isFinite(raw.maxChars) && raw.maxChars >= 50 && raw.maxChars <= 8000) cfg.maxChars = Math.floor(raw.maxChars);
    if (typeof raw.role === 'string' && raw.role.trim()) cfg.role = raw.role.trim();
    if (Number.isInteger(raw.retries) && raw.retries >= 0 && raw.retries <= 5) cfg.retries = raw.retries;
  }
  return cfg;
}

// The one text the directions put in double quotes ("..", „..“, “..”, «..», »..«), if there is exactly one.
// cued = a word such as "Text", "soll stehen", "should say" stands right before the quote.
const TEXT_CUE = /(?:text|schrift|schriftzug|überschrift|ueberschrift|headline|wording|stehen|steht|says?|reads?)[^.!?"„“”«»\n]{0,25}$/i;
function directedText(directions) {
  const source = String(directions ?? '');
  const found = [...source.matchAll(/(?:"([^"\n]{2,160})"|„([^“”"\n]{2,160})[“”"]|“([^”\n]{2,160})”|«([^»\n]{2,160})»|»([^«\n]{2,160})«)/g)]
    .map(m => ({ text: (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim(), at: m.index })).filter(m => m.text);
  if (found.length !== 1) return null;
  return { text: found[0].text, cued: TEXT_CUE.test(source.slice(0, found[0].at)) };
}

function quotedText(directions) {
  return directedText(directions)?.text ?? null;
}

function normText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

// Same words apart from spelling slips, case and punctuation (the rewrite model sometimes drops a letter).
function nearText(a, b) {
  const x = normText(a);
  const y = normText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const limit = Math.max(1, Math.floor(Math.max(x.length, y.length) * 0.2));
  return Math.abs(x.length - y.length) <= limit && editDistance(x, y) <= limit;
}

function cleanDirections(value, maxChars = DEFAULTS.maxChars) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return text ? text.slice(0, maxChars) : null;
}

// Directions of one video: the intake wins when it carries them, else the stored queue payload of that video.
function directionsOf({ intake = null, db = null, jobId = null } = {}, maxChars = DEFAULTS.maxChars) {
  const own = cleanDirections(intake?.thumbnailDirections, maxChars);
  if (own) return own;
  if (!db || typeof db.prepare !== 'function' || !jobId) return null;
  try {
    const row = db.prepare('SELECT payload_json FROM queue_jobs WHERE id = ?').get(jobId);
    const payload = row && typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : null;
    return cleanDirections(payload?.thumbnailDirections, maxChars);
  } catch {
    return null;
  }
}

function pickTarget(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return -1;
  const first = variants.findIndex(v => FIRST_TYPES.has(String(v?.variant_type || '')));
  return first >= 0 ? first : 0;
}

function labelOf(variant, index = 0) {
  return `${variant?.variant_type || 'variant'}-${variant?.variant_id ?? index + 1}`;
}

// The app ends every image prompt with a fixed sentence that names the thumbnail text. Split it off and put it back
// with the new text, so the prompt and the stored overlay text never disagree.
function splitPrompt(prompt) {
  const text = String(prompt ?? '');
  const at = text.lastIndexOf(TEXT_CLAUSE);
  return at < 0 ? { base: text.trim(), tail: null } : { base: text.slice(0, at).trim(), tail: text.slice(at) };
}

function joinPrompt(base, tail, oldOverlay, newOverlay, hasReference) {
  const oldQuoted = `"${oldOverlay}"`;
  if (tail && oldOverlay && tail.includes(oldQuoted)) {
    const at = tail.indexOf(oldQuoted);
    return `${base}${tail.slice(0, at)}"${newOverlay}"${tail.slice(at + oldQuoted.length)}`;
  }
  return `${base}${TEXT_CLAUSE}${newOverlay}${TEXT_CLAUSE_END}${hasReference ? '' : NO_REFERENCE_END}`;
}

function parseJson(text) {
  if (text && typeof text === 'object') return text;
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

function buildUser({ directions, variant, base, language, hasReference, videoTitle }) {
  return JSON.stringify({
    owner_directions: directions,
    package: {
      title: variant?.title ?? null,
      hook: variant?.hook ?? null,
      overlay_text: variant?.overlay_text ?? '',
      image_prompt: base,
    },
    has_reference: !!hasReference,
    video_title: videoTitle ?? null,
    output_language: language ?? null,
  });
}

// Without a rewrite: the directions are added to the prompt as written. A single quoted text in the directions
// still becomes the thumbnail text, so the prompt never asks for two different headlines.
function appendedVariant(variant, directions, hasReference) {
  const old = String(variant?.overlay_text ?? '').trim();
  const forced = quotedText(directions);
  const overlay = forced || old;
  let { base, tail } = splitPrompt(variant?.image_prompt);
  if (forced && old && forced !== old) base = base.split(`"${old}"`).join(`"${forced}"`);
  const note = `${base}\n\nChannel owner's directions for this thumbnail. Follow them exactly; where they contradict the style above, they win: ${directions}`;
  return { ...variant, overlay_text: overlay || variant?.overlay_text, image_prompt: overlay ? joinPrompt(note, tail, old, overlay, hasReference) : note };
}

// One LLM call that rewrites the package. Throws when the answer is unusable; the caller then appends the directions.
async function rewriteVariant({ variant, directions, language, hasReference, videoTitle, jobId, role, llm }) {
  const oldOverlay = String(variant?.overlay_text ?? '').trim();
  const { base, tail } = splitPrompt(variant?.image_prompt);
  if (!base) throw new Error('package has no image prompt');
  const answer = await llm({ role, system: SYSTEM, user: buildUser({ directions, variant, base, language, hasReference, videoTitle }), schema: SCHEMA, jobId });
  const parsed = parseJson(answer?.text ?? answer);
  let prompt = splitPrompt(typeof parsed?.image_prompt === 'string' ? parsed.image_prompt : '').base;
  if (prompt.length < 40) throw new Error('rewrite returned no usable image prompt');
  let overlay = typeof parsed?.overlay_text === 'string' && parsed.overlay_text.trim() ? parsed.overlay_text.trim() : oldOverlay;
  // The quoted text of the directions is taken letter for letter, never the model's copy of it.
  const directed = directedText(directions);
  let textForced = false;
  if (directed && overlay !== directed.text && (directed.cued || nearText(overlay, directed.text))) {
    if (overlay.length >= 4) prompt = prompt.split(overlay).join(directed.text);
    overlay = directed.text;
    textForced = true;
  }
  return {
    variant: { ...variant, overlay_text: overlay, image_prompt: overlay ? joinPrompt(prompt, tail, oldOverlay, overlay, hasReference) : prompt },
    textChanged: overlay !== oldOverlay,
    textForced,
    applied: typeof parsed?.applied === 'string' ? parsed.applied.trim().slice(0, 300) : '',
  };
}

// Applies the directions to package 1 of the writer's result. Never throws except for the app's own pause signal.
async function applyToSet(result, { directions, language, hasReference, videoTitle, jobId, role = DEFAULTS.role, retries = DEFAULTS.retries, llm, emit = () => {}, stats = null, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const variants = Array.isArray(result?.variants) ? result.variants : [];
  const index = pickTarget(variants);
  if (index < 0 || !directions) return result;
  const target = variants[index];
  const label = labelOf(target, index);
  let next = null;
  let mode = 'rewritten';
  let note = '';
  let textChanged = false;
  let lastError = null;
  for (let attempt = 0; attempt <= retries && !next; attempt += 1) {
    try {
      if (attempt > 0) await sleep(1500 * attempt);
      const done = await rewriteVariant({ variant: target, directions, language, hasReference, videoTitle, jobId, role, llm });
      next = done.variant;
      note = done.applied;
      textChanged = done.textChanged;
      if (stats) stats.rewritten += 1;
    } catch (error) {
      if (error?.pauseRun === true) throw error;
      lastError = error;
      if (stats) stats.failed += 1;
    }
  }
  if (!next) {
    mode = 'appended';
    note = String(lastError?.message || lastError).slice(0, 200);
    next = appendedVariant(target, directions, hasReference);
    textChanged = String(next.overlay_text ?? '') !== String(target?.overlay_text ?? '').trim();
    if (stats) stats.appended += 1;
  }
  const text = String(next.overlay_text ?? '');
  emit({
    level: mode === 'rewritten' ? undefined : 'warn',
    step: 'thumbnails',
    message: mode === 'rewritten'
      ? `Thumbnail directions applied to ${label}: text "${text}"${textChanged ? '' : ' (text unchanged)'}`
      : `Thumbnail directions could not be worked into ${label} (${note}) — they were added to its image prompt as written, text "${text}".`,
    data: { variantLabel: label, mode, textChanged, overlayText: text, directions: directions.slice(0, 500), note },
  });
  if (stats) stats.last = { at: new Date().toISOString(), jobId: jobId ?? null, label, mode, textChanged };
  const copy = variants.slice();
  copy[index] = next;
  return { ...result, variants: copy, thumbnailDirections: { variantId: next.variant_id ?? null, variantType: next.variant_type ?? null, mode } };
}

// The finished thumbnail that belongs to package 1: reference clone / title only, else the lowest variant id.
function pinIndex(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length < 2) return -1;
  const first = thumbnails.findIndex(t => FIRST_TYPES.has(String(t?.variantType || '')));
  if (first >= 0) return first;
  let best = -1;
  thumbnails.forEach((t, i) => {
    const id = Number(t?.variantId);
    if (Number.isFinite(id) && (best < 0 || id < Number(thumbnails[best].variantId))) best = i;
  });
  return best;
}

// native: { writer(args) = the app's package writer, llm(args) = the app's role call, runLlm(jobId, fn) = LLM lane }
function wrapSetGenerator(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbDirections) return original;
  const stats = native.stats || newStats();
  const knob = typeof native.readKnob === 'function' ? native.readKnob : readKnob;
  const runLlm = typeof native.runLlm === 'function' ? native.runLlm : (jobId, fn) => fn();
  async function thumbnailDirectionsSet(args) {
    stats.sets += 1;
    let cfg = DEFAULTS;
    let directions = null;
    const ctx = args?.ctx;
    try {
      cfg = knob();
      if (cfg.enabled && ctx && typeof native.writer === 'function' && typeof native.llm === 'function') {
        directions = directionsOf({ intake: args.intake, db: ctx.db, jobId: ctx.jobId }, cfg.maxChars);
      }
    } catch {
      directions = null;
    }
    if (!directions) return original.apply(this, arguments);
    stats.withDirections += 1;
    const emit = typeof ctx.emit === 'function' ? ctx.emit : () => {};
    const previous = ctx.deps;
    const inner = typeof previous?.thumbnailPromptWriter === 'function' ? previous.thumbnailPromptWriter : null;
    const deps = {
      ...(previous || {}),
      thumbnailPromptWriter: async a => {
        const jobId = a?.jobId ?? ctx.jobId;
        const base = inner ? await inner(a) : await runLlm(jobId, () => native.writer(a));
        return applyToSet(base, {
          directions,
          language: a?.language,
          hasReference: !!a?.refThumbnailDescription,
          videoTitle: a?.videoTitle,
          jobId,
          role: cfg.role,
          retries: cfg.retries,
          sleep: native.sleep,
          llm: request => runLlm(jobId, () => native.llm(request)),
          emit,
          stats,
        });
      },
    };
    // The generator reads ctx.deps in its first statement, so the swap only has to hold for the synchronous start.
    let promise;
    let swapped = false;
    const hadOwn = Object.prototype.hasOwnProperty.call(ctx, 'deps');
    try { ctx.deps = deps; swapped = ctx.deps === deps; } catch { swapped = false; }
    if (swapped) {
      try { promise = original.call(this, args); } finally {
        try { if (hadOwn) ctx.deps = previous; else delete ctx.deps; } catch { /* keep */ }
      }
    } else {
      promise = original.call(this, { ...args, ctx: Object.create(ctx, { deps: { value: deps, enumerable: true, writable: true, configurable: true } }) });
    }
    const list = await promise;
    if (cfg.pinFirst && Array.isArray(list)) {
      const at = pinIndex(list);
      if (at > 0) {
        const [first] = list.splice(at, 1);
        list.unshift(first);
        stats.pinned += 1;
        emit({ step: 'thumbnails', message: `Thumbnail directions: ${first.variantType || 'variant'}-${first.variantId ?? ''} stays thumbnail 1 (main thumbnail).`, data: { variantId: first.variantId ?? null } });
      }
    }
    return list;
  }
  thumbnailDirectionsSet.__vfThumbDirections = true;
  thumbnailDirectionsSet.stats = stats;
  return thumbnailDirectionsSet;
}

module.exports = {
  VERSION, KNOB, DEFAULTS, SYSTEM, SCHEMA, TEXT_CLAUSE,
  newStats, readKnob, cleanDirections, directionsOf, quotedText, directedText, nearText, pickTarget, pinIndex, splitPrompt, joinPrompt, parseJson,
  buildUser, appendedVariant, rewriteVariant, applyToSet, wrapSetGenerator,
};
