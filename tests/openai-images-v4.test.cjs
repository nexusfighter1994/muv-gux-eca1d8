'use strict';
// openai-images-v4 (2026-12-19): edits try editModelTry (2.5) first, one fallback to editModel when OpenAI refuses the model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const adapter = require(process.env.OI_MODULE || '../node/openai-images.cjs');
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 1)]);
const knob = obj => () => adapter.chosenModels(() => JSON.stringify(obj));
function setup(models, refuse = null) {
  const calls = [], events = [];
  const render = adapter.createOpenAIImagesRenderer({
    request: async (url, options) => {
      calls.push({ url, options });
      const m = options.json ? options.json.model : options.form.get('model');
      if (refuse && refuse(m)) throw Object.assign(Error('http 400'), { code: 'http_400', detail: { status: 400, body: '{"error":{"message":"The model ' + m + ' is not supported for image edits"}}' } });
      return { data: [{ b64_json: PNG.toString('base64') }] };
    },
    download: async () => { throw Error('no download expected'); }, recordUsage: () => {}, emit: e => events.push(e), models,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oi4-'));
  const ref = path.join(dir, 'ref.png'); fs.writeFileSync(ref, PNG);
  const route = { id: adapter.ID, provider: adapter.ID, model: 'gpt-image-2', credential: { apiKey: 'test-key' } };
  const sent = i => calls[i].options.json ? calls[i].options.json.model : calls[i].options.form.get('model');
  return { calls, events, render, dir, ref, route, sent };
}
const K = { model: 'gpt-image-2.5-flare', editModel: 'gpt-image-2', editModelTry: 'gpt-image-2.5-flare' };

test('v4: knob editModelTry is read (allowed ids only)', () => {
  assert.equal(adapter.VERSION, 'openai-images-v4');
  assert.equal(adapter.chosenModels(() => JSON.stringify(K)).editModelTry, 'gpt-image-2.5-flare');
  assert.equal(adapter.chosenModels(() => '{"editModelTry":"dall-e-3"}').editModelTry, null);
});

test('v4: an edit goes out with 2.5 first; generations unchanged', async () => {
  adapter.editTry.offUntil = 0;
  const t = setup(knob(K));
  const a = await t.render({ route: t.route, prompt: 'p', destPath: path.join(t.dir, 'a.png'), variant: 'high', referenceImagePaths: [t.ref] });
  assert.equal(t.calls[0].url, 'https://api.openai.com/v1/images/edits'); assert.equal(t.sent(0), 'gpt-image-2.5-flare'); assert.equal(t.calls.length, 1);
  assert.equal(a.model, 'gpt-image-2.5-flare');
  await t.render({ route: t.route, prompt: 'p', destPath: path.join(t.dir, 'b.png'), variant: 'high' });
  assert.equal(t.sent(1), 'gpt-image-2.5-flare');
});

test('v4: OpenAI refuses 2.5 for edits -> same edit once more with gpt-image-2, then 2.5 edits pause', async () => {
  adapter.editTry.offUntil = 0;
  const t = setup(knob(K), m => m === 'gpt-image-2.5-flare');
  const a = await t.render({ route: t.route, prompt: 'p', destPath: path.join(t.dir, 'c.png'), variant: 'high', referenceImagePaths: [t.ref] });
  assert.deepEqual([t.sent(0), t.sent(1)], ['gpt-image-2.5-flare', 'gpt-image-2']); assert.equal(a.model, 'gpt-image-2');
  assert.ok(t.events.some(e => /refused gpt-image-2.5-flare for an edit/.test(e.message)));
  await t.render({ route: t.route, prompt: 'p', destPath: path.join(t.dir, 'd.png'), variant: 'high', referenceImagePaths: [t.ref] });
  assert.equal(t.sent(2), 'gpt-image-2', 'paused: straight to gpt-image-2'); assert.equal(t.calls.length, 3);
  adapter.editTry.offUntil = 0;
});

test('v4: other errors are not retried; no editModelTry = v3 behaviour', async () => {
  adapter.editTry.offUntil = 0;
  const t = setup(knob(K), () => true);
  t.render; // a refusal of gpt-image-2 after the fallback propagates
  await assert.rejects(t.render({ route: t.route, prompt: 'p', destPath: path.join(t.dir, 'e.png'), variant: 'high', referenceImagePaths: [t.ref] }));
  assert.equal(t.calls.length, 2);
  adapter.editTry.offUntil = 0;
  const u = setup(knob({ model: 'gpt-image-2.5-flare', editModel: 'gpt-image-2' }));
  await u.render({ route: u.route, prompt: 'p', destPath: path.join(u.dir, 'f.png'), variant: 'high', referenceImagePaths: [u.ref] });
  assert.equal(u.sent(0), 'gpt-image-2');
  assert.equal(adapter.modelRejected({ detail: { status: 400, body: 'Invalid size 1536x864' } }), false);
  assert.equal(adapter.modelRejected({ detail: { status: 500, body: 'model' } }), false);
});
