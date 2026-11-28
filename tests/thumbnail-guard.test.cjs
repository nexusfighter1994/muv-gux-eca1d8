'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const G = require('../node/thumbnail-guard.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-thumbguard-'));
const put = (name, body) => { const p = path.join(tmp, name); fs.writeFileSync(p, body); return p; };
const cfg = over => () => ({ ...G.DEFAULTS, ...over });
const J = defects => JSON.stringify({ defects });
const CUT_TOP = { kind: 'cut_text', edge: 'top', where: 'top', what: 'headline cut at the top', fix: 'move text down' };
const HAND = { kind: 'ai_error', edge: null, where: 'left', what: 'six fingers', fix: 'five fingers' };

(async () => {
  // knob
  assert.deepStrictEqual(G.readKnob('x', () => { throw new Error('ENOENT'); }), G.DEFAULTS);
  assert.deepStrictEqual(G.readKnob('x', () => '{"enabled":false,"maxEdits":1,"cropShift":false,"paidFallback":true,"role":"thumbnailValidator","budgetSec":300}'),
    { enabled: false, maxEdits: 1, cropShift: false, paidFallback: true, confirm: true, role: 'thumbnailValidator', budgetSec: 300 });
  assert.strictEqual(G.readKnob('x', () => '{"confirm":false}').confirm, false);
  assert.deepStrictEqual(G.readKnob('x', () => '{"maxEdits":9,"budgetSec":5,"role":"x; drop"}'), G.DEFAULTS);

  // parse
  assert.deepStrictEqual(G.parseCheck('```json\n{"defects":[]}\n```'), { defects: [] });
  assert.strictEqual(G.parseCheck('no json'), null);
  assert.strictEqual(G.parseCheck('{"ok":true}'), null, 'missing defects array = failed check, not clean');
  const p = G.parseCheck(J([CUT_TOP, { kind: 'style', what: 'ugly' }, { ...HAND, edge: 'top' }]));
  assert.strictEqual(p.defects.length, 2, 'unknown kinds are dropped');
  assert.strictEqual(p.defects[1].edge, null, 'edge only for cut text');

  // prompts
  const ep = G.editPrompt([CUT_TOP, HAND], 'LA GLACE TOMBE');
  assert.ok(ep.includes('Fix ONLY') && ep.includes('six fingers') && ep.includes('"LA GLACE TOMBE"') && ep.includes('fully inside the image'));
  assert.ok(!G.editPrompt([HAND]).includes('fully inside the image'));
  assert.ok(G.checkUser({ overlayText: 'ABC' }).includes('EXPECTED_TEXT'));

  // crop box: 3:2 -> 16:9 at the top / bottom
  assert.deepStrictEqual(G.cropBox({ width: 1536, height: 1024, edge: 'top' }), { w: 1536, h: 864, x: 0, y: 0 });
  assert.deepStrictEqual(G.cropBox({ width: 1536, height: 1024, edge: 'bottom' }), { w: 1536, h: 864, x: 0, y: 160 });
  assert.strictEqual(G.cropBox({ width: 1536, height: 1024, edge: 'left' }), null);
  assert.strictEqual(G.cropBox({ width: 1920, height: 1080, edge: 'top' }), null, 'already 16:9');
  assert.strictEqual(G.uncroppedPathOf('/a/thumb-work-x-1.jpg'), path.normalize('/a/thumb-work-x-1.uncropped.jpg'));

  // harness: images are text files whose content names their "picture"; the checker answers per content
  function harness({ answers, edits = {}, settings = cfg({}), probe = { width: 1536, height: 1024 } }) {
    const calls = { check: [], edit: [], ffmpeg: [], events: [] };
    const guard = G.createThumbnailGuard({
      settings,
      check: async ({ file, role, system, user }) => {
        calls.check.push({ file: path.basename(file), role, user });
        assert.ok(system.includes('three kinds of defects'));
        const body = fs.readFileSync(file, 'utf8');
        let a = answers[body];
        if (Array.isArray(a)) a = a.length > 1 ? a.shift() : a[0];   // per-call answers: [first, second, ...]
        if (a instanceof Error) throw a;
        return a ?? J([]);
      },
      editFree: async ({ prompt, ref, target }) => {
        calls.edit.push({ ref: fs.readFileSync(ref, 'utf8'), prompt });
        const out = edits[fs.readFileSync(ref, 'utf8')];
        if (out === undefined) return null;
        fs.writeFileSync(target, out); return target;
      },
      editPaid: async ({ target }) => { calls.edit.push({ paid: true }); fs.writeFileSync(target, 'PAID'); return { targetPath: target }; },
      probe: async () => probe,
      ffmpeg: async args => { calls.ffmpeg.push(args); fs.writeFileSync(args[args.length - 1], `CROP ${args[args.indexOf('-vf') + 1]}`); },
      binDir: () => tmp,
    });
    const emit = e => calls.events.push(e);
    return { guard, calls, emit };
  }

  // clean image: one check, nothing written
  {
    const final = put('final-a.jpg', 'GOOD');
    const { guard, calls, emit } = harness({ answers: { GOOD: J([]) } });
    const r = await guard.run({ jobId: 'j', label: 'a-1', finalPath: final, workDir: tmp, overlayText: 'T', emit });
    assert.strictEqual(r.status, 'clean');
    assert.strictEqual(calls.check.length, 1); assert.strictEqual(calls.check[0].role, 'thumbnailRanker');
    assert.strictEqual(calls.edit.length, 0); assert.strictEqual(calls.events.length, 0);
    assert.strictEqual(guard.stats.clean, 1);
  }

  // cut text at the top: crop shift from the uncropped work image fixes it, no image edit
  {
    put('thumb-work-b-1.jpg', 'CENTER');
    put('thumb-work-b-1.uncropped.jpg', 'RAW');
    const final = put('final-b.jpg', 'CENTER');
    const { guard, calls, emit } = harness({ answers: { CENTER: J([CUT_TOP]), 'CROP crop=1536:864:0:0': J([]) } });
    const r = await guard.run({ jobId: 'j', label: 'b-1', finalPath: final, workDir: tmp, emit });
    assert.strictEqual(r.status, 'fixed'); assert.strictEqual(r.via, 'crop top');
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'CROP crop=1536:864:0:0');
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'thumb-guard-b-1-orig.jpg'), 'utf8'), 'CENTER', 'original kept');
    assert.strictEqual(calls.edit.length, 0);
    assert.ok(calls.events.some(e => /fixed via crop top/.test(e.message)));
  }

  // the final came from the app's own correction file: the crop uses that file's uncropped twin
  {
    put('thumb-work-c-1.jpg', 'FIRST');
    put('thumb-work-c-1-edit.jpg', 'CORRECTED');
    put('thumb-work-c-1-edit.uncropped.jpg', 'RAW2');
    const final = put('final-c.jpg', 'CORRECTED');
    const { guard, calls } = harness({ answers: { CORRECTED: J([{ ...CUT_TOP, edge: 'bottom' }]), 'CROP crop=1536:864:0:160': J([]) } });
    const r = await guard.run({ jobId: 'j', label: 'c-1', finalPath: final, workDir: tmp });
    assert.strictEqual(r.via, 'crop bottom');
    assert.ok(calls.ffmpeg[0].includes(path.join(tmp, 'thumb-work-c-1-edit.uncropped.jpg')));
  }

  // AI error: edit round 1 fixes it
  {
    const final = put('final-d.jpg', 'HANDS');
    const { guard, calls } = harness({ answers: { HANDS: J([HAND]), FIXED: J([]) }, edits: { HANDS: 'FIXED' } });
    const r = await guard.run({ jobId: 'j', label: 'd-1', finalPath: final, workDir: tmp, overlayText: 'X' });
    assert.strictEqual(r.status, 'fixed'); assert.strictEqual(r.via, 'edit 1');
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'FIXED');
    assert.strictEqual(calls.edit.length, 1); assert.ok(calls.edit[0].prompt.includes('six fingers'));
    assert.strictEqual(calls.ffmpeg.length, 0, 'no crop shift for AI errors');
  }

  // two defects, round 1 fixes one, round 2 the other (each round edits the current best)
  {
    const final = put('final-e.jpg', 'TWO');
    const { guard, calls } = harness({ answers: { TWO: J([HAND, { ...HAND, what: 'face' }]), ONE: J([HAND]), ZERO: J([]) }, edits: { TWO: 'ONE', ONE: 'ZERO' } });
    const r = await guard.run({ jobId: 'j', label: 'e-1', finalPath: final, workDir: tmp });
    assert.strictEqual(r.via, 'edit 2'); assert.deepStrictEqual(calls.edit.map(e => e.ref), ['TWO', 'ONE']);
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'ZERO');
  }

  // an edit that is not better is thrown away: the original stays untouched
  {
    const final = put('final-f.jpg', 'BAD');
    const { guard } = harness({ answers: { BAD: J([HAND]), WORSE: J([HAND, CUT_TOP]), SAME: J([HAND]) }, edits: { BAD: 'WORSE' } });
    const r = await guard.run({ jobId: 'j', label: 'f-1', finalPath: final, workDir: tmp });
    assert.strictEqual(r.status, 'kept'); assert.strictEqual(fs.readFileSync(final, 'utf8'), 'BAD');
    assert.ok(!fs.existsSync(path.join(tmp, 'thumb-guard-f-1-orig.jpg')));
    assert.strictEqual(guard.stats.kept, 1);
  }

  // free route delivers nothing: no paid call unless the knob allows it
  {
    const final = put('final-g.jpg', 'BAD2');
    const h1 = harness({ answers: { BAD2: J([HAND]) } });
    const r1 = await h1.guard.run({ jobId: 'j', label: 'g-1', finalPath: final, workDir: tmp, emit: h1.emit });
    assert.strictEqual(r1.status, 'kept'); assert.ok(!h1.calls.edit.some(e => e.paid));
    assert.ok(h1.calls.events.some(e => /free route only/.test(e.message) && e.level === 'warn'));
    const h2 = harness({ answers: { BAD2: J([HAND]), PAID: J([]) }, settings: cfg({ paidFallback: true }) });
    const r2 = await h2.guard.run({ jobId: 'j', label: 'g-2', finalPath: final, workDir: tmp });
    assert.strictEqual(r2.status, 'fixed'); assert.ok(h2.calls.edit.some(e => e.paid));
  }

  // failed check keeps everything; disabled does nothing; pauseRun passes through
  {
    const final = put('final-h.jpg', 'ERR');
    const h = harness({ answers: { ERR: new Error('model down') } });
    assert.strictEqual((await h.guard.run({ jobId: 'j', label: 'h-1', finalPath: final, workDir: tmp })).status, 'check failed');
    const off = harness({ answers: {}, settings: cfg({ enabled: false }) });
    assert.strictEqual((await off.guard.run({ jobId: 'j', label: 'h-2', finalPath: final, workDir: tmp })).status, 'off');
    assert.strictEqual(off.calls.check.length, 0);
    const pause = Object.assign(new Error('paused'), { pauseRun: true });
    const hp = harness({ answers: { ERR: pause } });
    await assert.rejects(hp.guard.run({ jobId: 'j', label: 'h-3', finalPath: final, workDir: tmp }), /paused/);
  }

  // maxEdits 0 = report only
  {
    const final = put('final-i.jpg', 'ONLYREPORT');
    const { guard, calls } = harness({ answers: { ONLYREPORT: J([HAND]) }, edits: { ONLYREPORT: 'X' }, settings: cfg({ maxEdits: 0 }) });
    assert.strictEqual((await guard.run({ jobId: 'j', label: 'i-1', finalPath: final, workDir: tmp })).status, 'kept');
    assert.strictEqual(calls.edit.length, 0);
  }

  // wrapVariant: result object untouched, guard runs on the finished file, errors never break the variant
  {
    const final = put('final-j.jpg', 'HANDS');
    const { guard, calls } = harness({ answers: { HANDS: J([HAND]), FIXED: J([]) }, edits: { HANDS: 'FIXED' } });
    const result = { variantId: 2, variantType: 'hook_variant', path: final, valid: false, overlayText: 'ZEIT?' };
    const wrapped = guard.wrapVariant(async () => result);
    assert.strictEqual(guard.wrapVariant(wrapped), wrapped, 'no double wrap');
    const out = await wrapped({ variant: { variant_type: 'hook_variant', variant_id: 2 }, slug: 's', jobId: 'j', emit: () => {} });
    assert.strictEqual(out, result); assert.strictEqual(out.valid, false);
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'FIXED');
    assert.ok(calls.check[0].user.includes('ZEIT?'));
    assert.strictEqual(await guard.wrapVariant(async () => null)({}), null);
    const broken = G.createThumbnailGuard({ settings: cfg({}), check: async () => J([HAND]), editFree: async () => { throw new TypeError('boom'); }, probe: async () => null, ffmpeg: async () => {}, binDir: () => { throw new Error('no dir'); } });
    const r = { path: final };
    assert.strictEqual(await broken.wrapVariant(async () => r)({ variant: {}, slug: 's' }), r);
    assert.strictEqual(broken.stats.errors, 1);
  }

  // wrapCrop: keeps the uncropped twin of thumbnail work files only
  {
    const work = put('thumb-work-k-1.jpg', 'UNCROPPED');
    const other = put('broll-image-1.jpg', 'OTHER');
    const { guard } = harness({ answers: {} });
    const seen = [];
    const crop = guard.wrapCrop(async f => { seen.push(path.basename(f)); fs.writeFileSync(f, 'CROPPED'); return { cropped: true }; });
    assert.deepStrictEqual(await crop(work), { cropped: true });
    await crop(other);
    assert.strictEqual(fs.readFileSync(G.uncroppedPathOf(work), 'utf8'), 'UNCROPPED');
    assert.ok(!fs.existsSync(G.uncroppedPathOf(other)));
    const off = harness({ answers: {}, settings: cfg({ cropShift: false }) });
    const w2 = put('thumb-work-k-2.jpg', 'U2');
    await off.guard.wrapCrop(async () => ({}))(w2);
    assert.ok(!fs.existsSync(G.uncroppedPathOf(w2)));
  }

  // second-check confirmation (23.11. false alarm "METTERN")
  {
    assert.deepStrictEqual(G.confirmedDefects([HAND, CUT_TOP], [HAND]), [HAND]);
    assert.deepStrictEqual(G.confirmedDefects([CUT_TOP], [{ ...CUT_TOP, edge: 'bottom' }]), [], 'cut text at another edge is not the same defect');
    assert.deepStrictEqual(G.confirmedDefects([HAND], []), []);
    assert.deepStrictEqual(G.confirmedDefects([HAND], null), []);
    const TYPO = { kind: 'text_error', edge: null, where: 'bottom', what: "'METTERN' has an extra T", fix: 'METERN' };
    const final = put('final-m.jpg', 'METERN');
    const h = harness({ answers: { METERN: [J([TYPO]), J([])] }, edits: { METERN: 'EDITED' } });
    const r = await h.guard.run({ jobId: 'j', label: 'm-1', finalPath: final, workDir: tmp, emit: h.emit });
    assert.strictEqual(r.status, 'unconfirmed');
    assert.strictEqual(h.calls.check.length, 2); assert.strictEqual(h.calls.edit.length, 0);
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'METERN', 'image untouched');
    assert.ok(h.calls.events.some(e => /did not confirm/.test(e.message)));
    assert.strictEqual(h.guard.stats.unconfirmed, 1); assert.strictEqual(h.guard.stats.flagged, 0);
    // confirmed only in part: the edit prompt carries only the confirmed defect
    const f2 = put('final-n.jpg', 'MIXED');
    const h2 = harness({ answers: { MIXED: [J([HAND, TYPO]), J([HAND])], FIXED2: J([]) }, edits: { MIXED: 'FIXED2' } });
    const r2 = await h2.guard.run({ jobId: 'j', label: 'n-1', finalPath: f2, workDir: tmp });
    assert.strictEqual(r2.status, 'fixed');
    assert.ok(h2.calls.edit[0].prompt.includes('six fingers') && !h2.calls.edit[0].prompt.includes('METTERN'));
    // confirm off: acts on the first check
    const f3 = put('final-o.jpg', 'ONEOFF');
    const h3 = harness({ answers: { ONEOFF: [J([HAND]), J([])], DONE3: J([]) }, edits: { ONEOFF: 'DONE3' }, settings: cfg({ confirm: false }) });
    assert.strictEqual((await h3.guard.run({ jobId: 'j', label: 'o-1', finalPath: f3, workDir: tmp })).status, 'fixed');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('thumbnail-guard tests ok');
})().catch(e => { console.error(e); process.exit(1); });
