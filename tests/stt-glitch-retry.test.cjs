'use strict';
// node --test tests/stt-glitch-retry.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const sg = require('../node/stt-glitch-retry.cjs');

// ~130 words per minute of normal speech, words of 2-9 letters.
const normal = (fromSec, toSec, perMin = 130) => {
  const out = [];
  const step = 60 / perMin;
  for (let t = fromSec; t < toSec; t += step) out.push({ word: 'Wort' + 'x'.repeat(Math.floor(t) % 5), start: t, end: t + step * 0.8 });
  return out;
};
// The glitch: one entry per letter (~650 per minute).
const letters = (fromSec, toSec, perMin = 650) => {
  const out = [];
  const step = 60 / perMin;
  const abc = 'einZufallderdieRettungbrachte';
  let i = 0;
  for (let t = fromSec; t < toSec; t += step) out.push({ word: abc[i++ % abc.length], start: t, end: t + step * 0.8 });
  return out;
};
const knob = (extra = {}) => () => ({ ...sg.DEFAULTS, ...extra });
const clipArgs = (extra = {}) => ({ providers: {}, clip: { path: '/x/trim-batch-1.mp3', index: 1, startTime: 300 }, language: 'German', jobId: 'job1', ...extra });

test('letters ignores punctuation and counts letters and digits', () => {
  assert.equal(sg.letters('„a,"'), 'a');
  assert.equal(sg.letters('...'), '');
  assert.equal(sg.letters('Wort.'), 'Wort');
  assert.equal(sg.letters('7'), '7');
});

test('detect: normal speech has no glitch window', () => {
  const d = sg.detect({ words: normal(0, 300) });
  assert.equal(d.glitch, false);
  assert.equal(d.windows.length, 0);
});

test('detect: a single-letter stretch is found with its window', () => {
  const d = sg.detect({ words: [...normal(0, 120), ...letters(120, 240), ...normal(240, 300)] });
  assert.equal(d.glitch, true);
  assert.deepEqual(d.windows.map(w => w.startSec), [120, 180]);
  assert.ok(d.singleShare > 0.4 && d.singleShare < 0.9);
});

test('detect: Spanish/Italian style short words (y, a, o, e) do not trigger', () => {
  const words = normal(0, 300).map((w, i) => (i % 6 === 0 ? { ...w, word: 'y' } : w));
  assert.equal(sg.detect({ words }).glitch, false);
});

test('detect: a clip that is all letters is a glitch by default; the overall guard is a knob', () => {
  assert.equal(sg.detect({ words: letters(0, 300, 600) }).glitch, true);
  assert.equal(sg.detect({ words: letters(0, 300, 600) }, { maxOverallSingleShare: 0.9 }).glitch, false);
  assert.equal(sg.detect({ words: letters(0, 300, 200) }).glitch, false);
});

test('isCharLanguage covers names and codes', () => {
  for (const l of ['Japanese', 'Mandarin Chinese', 'zh', 'zh-CN', 'ja', 'Thai', 'Cantonese']) assert.equal(sg.isCharLanguage(l), true, l);
  for (const l of ['German', 'English', 'Korean', 'Spanish', 'de', 'ko', null, '']) assert.equal(sg.isCharLanguage(l), false, String(l));
});

test('wrap: a clean clip is returned as is, one call', async () => {
  const calls = [];
  const orig = async a => { calls.push(a); return { text: 'x', words: normal(0, 300) }; };
  const stats = sg.newStats();
  const w = sg.wrapClipTranscribe(orig, { stats, knob: knob() });
  const r = await w(clipArgs());
  assert.equal(calls.length, 1);
  assert.equal(r.words.length, normal(0, 300).length);
  assert.equal(stats.checked, 1);
  assert.equal(stats.detected, 0);
});

test('wrap: a glitched clip is transcribed again with skipAi33pro and replaced', async () => {
  const calls = [];
  const bad = { text: 'bad', words: [...normal(0, 120), ...letters(120, 240), ...normal(240, 300)] };
  const good = { text: 'good', words: normal(0, 300) };
  const orig = async a => { calls.push(a); return a.skipAi33pro ? good : bad; };
  const stats = sg.newStats();
  const logs = [];
  const w = sg.wrapClipTranscribe(orig, { stats, knob: knob(), log: (lv, o, m) => logs.push([lv, m]) });
  const r = await w(clipArgs());
  assert.equal(r, good);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].skipAi33pro, true);
  assert.equal(calls[1].clip.path, '/x/trim-batch-1.mp3');
  assert.equal(stats.replaced, 1);
  assert.equal(stats.last.outcome, 'replaced');
  assert.equal(stats.last.clip, 2);
  assert.ok(logs.some(l => /re-transcribed/.test(l[1])));
});

test('wrap: retry still glitched or empty keeps the first transcript', async () => {
  const bad = { text: 'bad', words: [...normal(0, 120), ...letters(120, 240)] };
  for (const second of [bad, { text: '', words: [] }, null]) {
    const orig = async a => (a.skipAi33pro ? second : bad);
    const stats = sg.newStats();
    const r = await sg.wrapClipTranscribe(orig, { stats, knob: knob() })(clipArgs());
    assert.equal(r, bad);
    assert.equal(stats.kept, 1);
  }
});

test('wrap: retry that throws keeps the first transcript', async () => {
  const bad = { text: 'bad', words: [...normal(0, 120), ...letters(120, 240)] };
  const orig = async a => { if (a.skipAi33pro) throw new Error('replicate 500'); return bad; };
  const stats = sg.newStats();
  const r = await sg.wrapClipTranscribe(orig, { stats, knob: knob() })(clipArgs());
  assert.equal(r, bad);
  assert.equal(stats.retryFailed, 1);
  assert.match(stats.last.error, /replicate 500/);
});

test('wrap: no retry when already on skipAi33pro, for char languages, or when switched off', async () => {
  const bad = { text: 'bad', words: [...normal(0, 120), ...letters(120, 240)] };
  for (const [args, k] of [[clipArgs({ skipAi33pro: true }), knob()], [clipArgs({ language: 'Japanese' }), knob()], [clipArgs(), knob({ enabled: false })]]) {
    let n = 0;
    const orig = async () => { n += 1; return bad; };
    const r = await sg.wrapClipTranscribe(orig, { knob: k })(args);
    assert.equal(r, bad);
    assert.equal(n, 1);
  }
});

test('wrap: errors of the original pass through unchanged', async () => {
  const orig = async () => { const e = new Error('Transcription coverage remained invalid'); e.code = 'transcript_coverage'; throw e; };
  await assert.rejects(sg.wrapClipTranscribe(orig, { knob: knob() })(clipArgs()), { code: 'transcript_coverage' });
});

test('wrap: wrapping twice returns the same wrapper', () => {
  const orig = async () => ({ words: [] });
  const w = sg.wrapClipTranscribe(orig);
  assert.equal(sg.wrapClipTranscribe(w), w);
  assert.equal(w.original, orig);
});

test('readKnob merges the file over the defaults and survives a missing file', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sg-')), 'k.json');
  assert.deepEqual(sg.readKnob(f), { ...sg.DEFAULTS });
  fs.writeFileSync(f, JSON.stringify({ enabled: false, minEntries: 300 }));
  assert.equal(sg.readKnob(f).enabled, false);
  assert.equal(sg.readKnob(f).minEntries, 300);
  assert.equal(sg.readKnob(f).windowSec, 60);
});
