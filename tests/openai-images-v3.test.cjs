'use strict';
// openai-images-v3 (2026-12-17): model knob for the direct OpenAI image route.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const adapter = require(process.env.OI_MODULE || '../node/openai-images.cjs');

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 1)]);
function setup(models) {
  const calls = [];
  const render = adapter.createOpenAIImagesRenderer({
    request: async (url, options) => { calls.push({ url, options }); return { data: [{ b64_json: PNG.toString('base64') }] }; },
    download: async () => { throw Error('no download expected'); },
    recordUsage: () => {}, emit: () => {}, models,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oi3-'));
  const ref = path.join(dir, 'ref.png'); fs.writeFileSync(ref, PNG);
  const route = model => ({ id: adapter.ID, provider: adapter.ID, model, credential: { apiKey: 'test-key' } });
  const sent = i => calls[i].options.json ? calls[i].options.json.model : calls[i].options.form.get('model');
  return { calls, render, dir, ref, route, sent };
}
const knob = obj => () => adapter.chosenModels(() => JSON.stringify(obj));

test('knob reader: allowed ids only, missing or broken file = gpt-image-2', () => {
  assert.equal(adapter.VERSION, 'openai-images-v4');
  assert.equal(adapter.MODEL_KNOB, '/data/runtime/vf-openai-images.json');
  assert.deepEqual(adapter.chosenModels(() => { throw Error('ENOENT'); }), { model: 'gpt-image-2', editModel: 'gpt-image-2', editModelTry: null });
  assert.deepEqual(adapter.chosenModels(() => '{not json'), { model: 'gpt-image-2', editModel: 'gpt-image-2', editModelTry: null });
  assert.deepEqual(adapter.chosenModels(() => '{"model":"gpt-image-2.5-flare"}'), { model: 'gpt-image-2.5-flare', editModel: 'gpt-image-2', editModelTry: null });
  assert.deepEqual(adapter.chosenModels(() => '{"model":"dall-e-3","editModel":"gpt-image-9"}'), { model: 'gpt-image-2', editModel: 'gpt-image-2', editModelTry: null });
});

test('knob model 2.5-flare: generations use it, edits with a reference keep gpt-image-2', async () => {
  const t = setup(knob({ model: 'gpt-image-2.5-flare' }));
  const a = await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'a.png'), variant: 'high' });
  assert.deepEqual(a, { provider: 'openaiImages', model: 'gpt-image-2.5-flare' });
  assert.equal(t.calls[0].url, 'https://api.openai.com/v1/images/generations');
  assert.equal(t.sent(0), 'gpt-image-2.5-flare');
  const b = await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'b.png'), referenceImagePaths: [t.ref] });
  assert.equal(t.calls[1].url, 'https://api.openai.com/v1/images/edits');
  assert.equal(t.sent(1), 'gpt-image-2');
  assert.equal(b.model, 'gpt-image-2');
});

test('editModel 2.5-flare moves edits too; thumbnails follow the generation model', async () => {
  const t = setup(knob({ model: 'gpt-image-2.5-flare', editModel: 'gpt-image-2.5-flare' }));
  await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'c.png'), referenceImagePaths: [t.ref] });
  assert.equal(t.sent(0), 'gpt-image-2.5-flare');
  await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'd.png'), usageMeta: { category: 'thumbnails' } });
  assert.equal(t.sent(1), 'gpt-image-2.5-flare');
});

test('transparent stays on 2.5-flare whatever the knob says; no knob keeps v2 behaviour', async () => {
  const t = setup(knob({}));
  await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'e.png'), background: 'transparent', outputFormat: 'png' });
  assert.equal(t.sent(0), 'gpt-image-2.5-flare');
  await t.render({ route: t.route('gpt-image-2'), prompt: 'p', destPath: path.join(t.dir, 'f.png') });
  assert.equal(t.sent(1), 'gpt-image-2');
});

test('a route that already names 2.5-flare is not overridden by the knob', async () => {
  const t = setup(knob({ model: 'gpt-image-2' }));
  await t.render({ route: t.route('gpt-image-2.5-flare'), prompt: 'p', destPath: path.join(t.dir, 'g.png') });
  assert.equal(t.sent(0), 'gpt-image-2.5-flare');
});
