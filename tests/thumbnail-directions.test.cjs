'use strict';
// node --test tests/thumbnail-directions.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const td = require('../node/thumbnail-directions.cjs');

const CLAUSE = (text, ref = true) => `\n\nThe thumbnail text is exactly "${text}" — spell it letter for letter, including every accent and umlaut, and add no other headline text.${ref ? '' : ' 16:9 YouTube thumbnail, high contrast; the quoted overlay is the only readable lettering added to the picture.'}`;
const variants = () => [
  { variant_id: 1, variant_type: 'reference_clone', title: 'T1', hook: 'h1', overlay_text: 'ALT', image_prompt: `A rusty truck in a barn, yellow headline top left, style of the reference.${CLAUSE('ALT')}` },
  { variant_id: 2, variant_type: 'hook_variant', title: 'T2', hook: 'h2', overlay_text: 'ZWEI', image_prompt: `A second scene with enough words to be a prompt.${CLAUSE('ZWEI')}` },
  { variant_id: 3, variant_type: 'hook_variant', title: 'T3', hook: 'h3', overlay_text: 'DREI', image_prompt: `A third scene with enough words to be a prompt.${CLAUSE('DREI')}` },
];
const db = payload => ({ prepare: () => ({ get: id => (id === 'job1' ? { payload_json: JSON.stringify(payload) } : undefined) }) });
const okLlm = calls => async request => {
  calls.push(request);
  return { text: JSON.stringify({ overlay_text: 'NIE WIEDER', image_prompt: 'A rusty truck in a barn, plain white headline "NIE WIEDER" on a plain white bar, layout of the reference thumbnail.', applied: 'Text and text style set as directed.' }) };
};

test('cleanDirections trims, caps and rejects empty input', () => {
  assert.equal(td.cleanDirections('  Text "A"\r\nweiss  '), 'Text "A"\nweiss');
  assert.equal(td.cleanDirections('   '), null);
  assert.equal(td.cleanDirections(null), null);
  assert.equal(td.cleanDirections('x'.repeat(50), 10), 'x'.repeat(10));
});

test('directionsOf prefers the intake and falls back to the stored queue payload', () => {
  assert.equal(td.directionsOf({ intake: { thumbnailDirections: ' a ' }, db: db({ thumbnailDirections: 'b' }), jobId: 'job1' }), 'a');
  assert.equal(td.directionsOf({ intake: {}, db: db({ thumbnailDirections: 'b' }), jobId: 'job1' }), 'b');
  assert.equal(td.directionsOf({ intake: {}, db: db({ videoTitle: 'x' }), jobId: 'job1' }), null);
  assert.equal(td.directionsOf({ intake: {}, db: db({ thumbnailDirections: 'b' }), jobId: 'other' }), null);
  assert.equal(td.directionsOf({ intake: {}, db: { prepare: () => { throw new Error('db'); } }, jobId: 'job1' }), null);
});

test('splitPrompt and joinPrompt keep the app sentence in step with the text', () => {
  const p = `Scene.${CLAUSE('ALT', false)}`;
  const { base, tail } = td.splitPrompt(p);
  assert.equal(base, 'Scene.');
  assert.equal(td.joinPrompt('New scene.', tail, 'ALT', 'NEU $1', false), `New scene.${CLAUSE('NEU $1', false)}`);
  assert.equal(td.joinPrompt('New scene.', null, 'ALT', 'NEU', true), `New scene.${CLAUSE('NEU', true)}`);
  assert.equal(td.joinPrompt('New scene.', null, 'ALT', 'NEU', false), `New scene.${CLAUSE('NEU', false)}`);
  assert.deepEqual(td.splitPrompt('No clause here'), { base: 'No clause here', tail: null });
});

test('pickTarget takes the reference clone / title only package, else the first', () => {
  assert.equal(td.pickTarget(variants()), 0);
  const v = variants().reverse();
  assert.equal(td.pickTarget(v), 2);
  assert.equal(td.pickTarget([{ variant_type: 'hook_variant' }, { variant_type: 'title_only' }]), 1);
  assert.equal(td.pickTarget([{ variant_type: 'hook_variant' }]), 0);
  assert.equal(td.pickTarget([]), -1);
});

test('applyToSet rewrites only package 1 and reports it', async () => {
  const calls = [];
  const events = [];
  const stats = td.newStats();
  const input = { core_promise: 'p', variants: variants() };
  const out = await td.applyToSet(input, { directions: 'Text "NIE WIEDER" in Weiss', language: 'German', hasReference: true, videoTitle: 'V', jobId: 'job1', llm: okLlm(calls), emit: e => events.push(e), stats });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, 'thumbnailPromptWriter');
  const user = JSON.parse(calls[0].user);
  assert.equal(user.owner_directions, 'Text "NIE WIEDER" in Weiss');
  assert.equal(user.package.overlay_text, 'ALT');
  assert.ok(!user.package.image_prompt.includes('The thumbnail text is exactly'));
  assert.equal(out.variants[0].overlay_text, 'NIE WIEDER');
  assert.ok(out.variants[0].image_prompt.endsWith(CLAUSE('NIE WIEDER')));
  assert.ok(out.variants[0].image_prompt.startsWith('A rusty truck in a barn, plain white headline'));
  assert.equal(out.variants[0].variant_id, 1);
  assert.equal(out.variants[0].title, 'T1');
  assert.deepEqual(out.variants.slice(1), variants().slice(1));
  assert.deepEqual(input.variants, variants(), 'input is not changed in place');
  assert.deepEqual(out.thumbnailDirections, { variantId: 1, variantType: 'reference_clone', mode: 'rewritten' });
  assert.equal(out.core_promise, 'p');
  assert.equal(events.length, 1);
  assert.match(events[0].message, /Thumbnail directions applied to reference_clone-1: text "NIE WIEDER"$/);
  assert.equal(stats.rewritten, 1);
});

test('applyToSet keeps the old text when the answer gives none', async () => {
  const llm = async () => ({ text: '```json\n{"image_prompt":"A rusty truck in a barn with a plain white background behind the headline.","applied":"bg"}\n```' });
  const events = [];
  const out = await td.applyToSet({ variants: variants() }, { directions: 'weisser Hintergrund', hasReference: true, llm, emit: e => events.push(e) });
  assert.equal(out.variants[0].overlay_text, 'ALT');
  assert.ok(out.variants[0].image_prompt.endsWith(CLAUSE('ALT')));
  assert.match(events[0].message, /\(text unchanged\)$/);
});

const noSleep = async () => {};

test('quotedText: exactly one double-quoted text, any quote style', () => {
  assert.equal(td.quotedText('Text: "NIE WIEDER" in Weiss'), 'NIE WIEDER');
  assert.equal(td.quotedText('Text „DAS WAR’S“ oben'), 'DAS WAR’S');
  assert.equal(td.quotedText('Text “HELLO”'), 'HELLO');
  assert.equal(td.quotedText('«BONJOUR» en blanc'), 'BONJOUR');
  assert.equal(td.quotedText('»HALLO« in Rot'), 'HALLO');
  assert.equal(td.quotedText('"A1" statt "B2"'), null);
  assert.equal(td.quotedText("geht's ohne Kasten"), null);
  assert.equal(td.quotedText(''), null);
});

test('applyToSet tries again, then appends the directions; the pause signal is passed on', async () => {
  const events = [];
  const stats = td.newStats();
  let calls = 0;
  const out = await td.applyToSet({ variants: variants() }, { directions: 'kein Pfeil, Schrift rot', hasReference: true, sleep: noSleep, llm: async () => { calls += 1; throw new Error('route down'); }, emit: e => events.push(e), stats });
  assert.equal(calls, 3);
  assert.equal(out.variants[0].overlay_text, 'ALT');
  assert.ok(out.variants[0].image_prompt.includes("Channel owner's directions for this thumbnail. Follow them exactly; where they contradict the style above, they win: kein Pfeil, Schrift rot"));
  assert.ok(out.variants[0].image_prompt.endsWith(CLAUSE('ALT')));
  assert.equal(out.thumbnailDirections.mode, 'appended');
  assert.equal(events[0].level, 'warn');
  assert.deepEqual([stats.appended, stats.failed, stats.rewritten], [1, 3, 0]);
  const bad = await td.applyToSet({ variants: variants() }, { directions: 'x', hasReference: true, retries: 0, llm: async () => ({ text: '{"image_prompt":"short"}' }) });
  assert.equal(bad.thumbnailDirections.mode, 'appended');
  const pause = Object.assign(new Error('pause'), { pauseRun: true });
  await assert.rejects(td.applyToSet({ variants: variants() }, { directions: 'x', llm: async () => { throw pause; } }), /pause/);
});

test('applyToSet: second try succeeds', async () => {
  const stats = td.newStats();
  let n = 0;
  const llm = async request => { n += 1; if (n === 1) throw new Error('POST request aborted by the caller'); return okLlm([])(request); };
  const out = await td.applyToSet({ variants: variants() }, { directions: 'Text "NIE WIEDER"', hasReference: true, sleep: noSleep, llm, stats });
  assert.equal(n, 2);
  assert.equal(out.thumbnailDirections.mode, 'rewritten');
  assert.equal(out.variants[0].overlay_text, 'NIE WIEDER');
  assert.deepEqual([stats.rewritten, stats.failed, stats.appended], [1, 1, 0]);
});

test('applyToSet: without a rewrite a single quoted text still becomes the thumbnail text', async () => {
  const events = [];
  const v = variants();
  v[0].image_prompt = `Truck. Headline text "ALT" top left.${CLAUSE('ALT')}`;
  const out = await td.applyToSet({ variants: v }, { directions: 'Text: "NEU HIER" in Weiss', hasReference: true, retries: 0, llm: async () => { throw new Error('down'); }, emit: e => events.push(e) });
  assert.equal(out.variants[0].overlay_text, 'NEU HIER');
  assert.ok(out.variants[0].image_prompt.startsWith('Truck. Headline text "NEU HIER" top left.'));
  assert.ok(out.variants[0].image_prompt.endsWith(CLAUSE('NEU HIER')));
  assert.ok(!out.variants[0].image_prompt.includes('"ALT"'));
  assert.match(events[0].message, /text "NEU HIER"\.$/);
  assert.equal(events[0].data.textChanged, true);
});

test('directedText and nearText', () => {
  assert.deepEqual(td.directedText('Thumbnail Text: "60 JAHRE VERSTECKT" in Weiss'), { text: '60 JAHRE VERSTECKT', cued: true });
  assert.deepEqual(td.directedText('im thumbnail soll stehen „NIEMAND HAT ES GEMERKT“ auf weiss'), { text: 'NIEMAND HAT ES GEMERKT', cued: true });
  assert.deepEqual(td.directedText('Farben wie bei "Coca-Cola", kein Pfeil'), { text: 'Coca-Cola', cued: false });
  assert.deepEqual(td.directedText('Text in Rot. Stil wie "Retro"'), { text: 'Retro', cued: false });
  assert.equal(td.directedText('ohne Anführungszeichen'), null);
  assert.equal(td.nearText('60 JAHRE VERSTEKT', '60 JAHRE VERSTECKT'), true);
  assert.equal(td.nearText('niemand hat es gemerkt!', 'NIEMAND HAT ES GEMERKT'), true);
  assert.equal(td.nearText('UNTER DEM PARKPLATZ', 'Coca-Cola'), false);
  assert.equal(td.nearText('', 'A'), false);
});

test('applyToSet: the quoted text of the directions is taken letter for letter', async () => {
  const answer = (overlay, prompt) => async () => ({ text: JSON.stringify({ overlay_text: overlay, image_prompt: prompt, applied: 'x' }) });
  // the model drops a letter -> the text of the directions wins, also inside the prompt
  const slip = await td.applyToSet({ variants: variants() }, { directions: 'Thumbnail Text: "60 JAHRE VERSTECKT" in Weiss', hasReference: true, llm: answer('60 JAHRE VERSTEKT', 'A rusty truck in a barn, plain white headline "60 JAHRE VERSTEKT" top left, layout of the reference.') });
  assert.equal(slip.variants[0].overlay_text, '60 JAHRE VERSTECKT');
  assert.ok(slip.variants[0].image_prompt.startsWith('A rusty truck in a barn, plain white headline "60 JAHRE VERSTECKT" top left'));
  assert.ok(slip.variants[0].image_prompt.endsWith(CLAUSE('60 JAHRE VERSTECKT')));
  assert.ok(!slip.variants[0].image_prompt.includes('VERSTEKT'));
  // the model writes another text although the directions name one after a cue word -> the directed text wins
  const other = await td.applyToSet({ variants: variants() }, { directions: 'soll stehen "NIE WIEDER"', hasReference: true, llm: answer('NEVER AGAIN', 'A rusty truck in a barn, headline "NEVER AGAIN" top left, layout of the reference thumbnail.') });
  assert.equal(other.variants[0].overlay_text, 'NIE WIEDER');
  assert.ok(other.variants[0].image_prompt.includes('headline "NIE WIEDER" top left'));
  // a quoted name without a cue word is not the thumbnail text
  const name = await td.applyToSet({ variants: variants() }, { directions: 'Farben wie bei "Coca-Cola", kein Pfeil', hasReference: true, llm: answer('ALT', 'A rusty truck in a barn, red and white colours, headline "ALT" top left, layout of the reference.') });
  assert.equal(name.variants[0].overlay_text, 'ALT');
  assert.ok(name.variants[0].image_prompt.endsWith(CLAUSE('ALT')));
});

test('applyToSet leaves a result without packages alone', async () => {
  const r = { variants: [] };
  assert.equal(await td.applyToSet(r, { directions: 'x', llm: async () => { throw new Error('never'); } }), r);
});

test('pinIndex finds the finished thumbnail of package 1', () => {
  assert.equal(td.pinIndex([{ variantType: 'hook_variant', variantId: 2 }, { variantType: 'reference_clone', variantId: 1 }]), 1);
  assert.equal(td.pinIndex([{ variantType: 'hook_variant', variantId: 3 }, { variantType: 'hook_variant', variantId: 2 }]), 1);
  assert.equal(td.pinIndex([{ variantType: 'reference_clone', variantId: 1 }]), -1);
});

// A stand-in for the app's set generator: reads ctx.deps first thing, asks the writer, "renders", ranks package 2 first.
function fakeGenerator(log) {
  return async function generator({ ctx, intake }) {
    const deps = ctx.deps || {};
    log.depsSeen = deps;
    await null;
    const args = { count: 3, language: intake.language, refThumbnailDescription: 'ref', videoTitle: intake.videoTitle, videoScript: 's', jobId: ctx.jobId };
    const set = typeof deps.thumbnailPromptWriter === 'function' ? await deps.thumbnailPromptWriter(args) : await log.writer(args);
    log.set = set;
    const done = set.variants.map(v => ({ variantId: v.variant_id, variantType: v.variant_type, overlayText: v.overlay_text, path: `/x/${v.variant_id}.jpg` }));
    return [done[1], done[0], done[2]];
  };
}

test('wrapSetGenerator: no directions -> the original runs untouched', async () => {
  const log = { writer: async () => ({ variants: variants() }) };
  const ctx = { jobId: 'job1', db: db({ videoTitle: 'x' }), emit: () => {} };
  const w = td.wrapSetGenerator(fakeGenerator(log), { writer: log.writer, llm: async () => { throw new Error('never'); }, readKnob: () => td.DEFAULTS });
  const list = await w({ ctx, intake: { language: 'German', videoTitle: 'V' } });
  assert.deepEqual(list.map(t => t.variantId), [2, 1, 3]);
  assert.equal(log.depsSeen.thumbnailPromptWriter, undefined);
  assert.equal('deps' in ctx, false);
  assert.equal(w.stats.withDirections, 0);
  assert.equal(td.wrapSetGenerator(w, {}), w, 'wrapping twice returns the same function');
});

test('wrapSetGenerator: directions -> package 1 rewritten, lane used, thumbnail 1 pinned, ctx restored', async () => {
  const calls = [];
  const lanes = [];
  const events = [];
  const log = { writer: async () => ({ variants: variants() }) };
  const depsBefore = { thumbnailRanker: () => 'r' };
  const ctx = { jobId: 'job1', db: db({ thumbnailDirections: 'Text "NIE WIEDER" in Weiss' }), emit: e => events.push(e), deps: depsBefore };
  const w = td.wrapSetGenerator(fakeGenerator(log), {
    writer: log.writer,
    llm: okLlm(calls),
    runLlm: async (jobId, fn) => { lanes.push(jobId); return fn(); },
    readKnob: () => td.DEFAULTS,
  });
  const promise = w({ ctx, intake: { language: 'German', videoTitle: 'V' } });
  assert.equal(ctx.deps, depsBefore, 'ctx.deps is back before the first await of the caller');
  const list = await promise;
  assert.equal(log.depsSeen.thumbnailRanker, depsBefore.thumbnailRanker);
  assert.equal(typeof log.depsSeen.thumbnailPromptWriter, 'function');
  assert.deepEqual(lanes, ['job1', 'job1']);
  assert.equal(calls.length, 1);
  assert.equal(log.set.variants[0].overlay_text, 'NIE WIEDER');
  assert.deepEqual(list.map(t => t.variantId), [1, 2, 3]);
  assert.equal(list[0].overlayText, 'NIE WIEDER');
  assert.equal(events.length, 2);
  assert.match(events[1].message, /reference_clone-1 stays thumbnail 1/);
  assert.equal(w.stats.pinned, 1);
});

test('wrapSetGenerator: knob off or pinFirst off', async () => {
  const log = { writer: async () => ({ variants: variants() }) };
  const mk = knob => td.wrapSetGenerator(fakeGenerator(log), { writer: log.writer, llm: okLlm([]), readKnob: () => ({ ...td.DEFAULTS, ...knob }) });
  const ctx = () => ({ jobId: 'job1', db: db({ thumbnailDirections: 'x' }), emit: () => {} });
  const off = await mk({ enabled: false })({ ctx: ctx(), intake: {} });
  assert.deepEqual(off.map(t => t.variantId), [2, 1, 3]);
  assert.equal(log.set.variants[0].overlay_text, 'ALT');
  const noPin = await mk({ pinFirst: false })({ ctx: ctx(), intake: {} });
  assert.deepEqual(noPin.map(t => t.variantId), [2, 1, 3]);
  assert.equal(log.set.variants[0].overlay_text, 'NIE WIEDER');
});

test('wrapSetGenerator: a frozen ctx still works (copy with deps)', async () => {
  const log = { writer: async () => ({ variants: variants() }) };
  const ctx = Object.freeze({ jobId: 'job1', db: db({ thumbnailDirections: 'x' }), emit: () => {} });
  const w = td.wrapSetGenerator(fakeGenerator(log), { writer: log.writer, llm: okLlm([]), readKnob: () => td.DEFAULTS });
  const list = await w({ ctx, intake: {} });
  assert.deepEqual(list.map(t => t.variantId), [1, 2, 3]);
});

test('wrapSetGenerator: an existing writer in deps is used instead of the native one', async () => {
  const log = { writer: async () => { throw new Error('native must not run'); } };
  const inner = async () => ({ variants: variants() });
  const ctx = { jobId: 'job1', db: db({ thumbnailDirections: 'x' }), emit: () => {}, deps: { thumbnailPromptWriter: inner } };
  const w = td.wrapSetGenerator(fakeGenerator(log), { writer: log.writer, llm: okLlm([]), readKnob: () => td.DEFAULTS });
  await w({ ctx, intake: {} });
  assert.equal(log.set.variants[0].overlay_text, 'NIE WIEDER');
  assert.equal(ctx.deps.thumbnailPromptWriter, inner);
});

test('readKnob: defaults, overrides, broken file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-'));
  const f = path.join(dir, 'k.json');
  assert.deepEqual(td.readKnob(f), { ...td.DEFAULTS });
  fs.writeFileSync(f, '{"enabled":false,"pinFirst":false,"maxChars":500,"role":"x","retries":0}');
  assert.deepEqual(td.readKnob(f), { enabled: false, pinFirst: false, maxChars: 500, role: 'x', retries: 0 });
  fs.writeFileSync(f, '{"retries":99,"maxChars":3}');
  assert.deepEqual(td.readKnob(f), { ...td.DEFAULTS });
  fs.writeFileSync(f, '{broken');
  assert.deepEqual(td.readKnob(f), { ...td.DEFAULTS });
  fs.rmSync(dir, { recursive: true, force: true });
});
