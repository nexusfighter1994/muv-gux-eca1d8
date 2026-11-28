'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const adapter = require(process.env.OI_MODULE || '../node/openai-images.cjs');

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 1)]);
const JPG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(200, 1)]);
function setup({ wide = () => true, fail = [] } = {}) {
  const calls = [], usage = [], events = [];
  const render = adapter.createOpenAIImagesRenderer({
    request: async (url, options) => {
      calls.push({ url, size: options.json ? options.json.size : options.form.get('size') });
      const f = fail.shift();
      if (f) throw f;
      return { data: [{ b64_json: (options.json?.output_format || options.form?.get('output_format')) === 'jpeg' ? JPG.toString('base64') : PNG.toString('base64') }] };
    },
    download: async () => { throw Error('no download expected'); },
    recordUsage: row => usage.push(row), emit: event => events.push(event), wide,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oi16-'));
  const route = { id: adapter.ID, provider: adapter.ID, model: 'gpt-image-2', credential: { apiKey: 'test-key' } };
  return { calls, usage, events, render, dir, route };
}
const http400 = msg => Object.assign(Error(msg), { code: 'http_400', detail: { status: 400 } });

test('size table', () => {
  assert.equal(adapter.sizeFor('16:9', { thumbnail: true }), '1536x864');
  assert.equal(adapter.sizeFor(undefined, { thumbnail: true }), '1536x864');
  assert.equal(adapter.sizeFor('16:9', { thumbnail: false }), '1536x1024', 'b-roll images keep 3:2 (pan room)');
  assert.equal(adapter.sizeFor('16:9', { thumbnail: true, wide: false }), '1536x1024', 'switch off');
  assert.equal(adapter.sizeFor('9:16', { thumbnail: true }), '1024x1536');
  assert.equal(adapter.sizeFor('1:1', { thumbnail: true }), '1024x1024');
  assert.equal(adapter.sizeFor('3:2', { thumbnail: true }), '1536x1024');
  for (const s of ['1536x864']) { const [w, h] = s.split('x').map(Number); assert.equal(w % 16, 0); assert.equal(h % 16, 0); }
});

test('knob reader', () => {
  assert.equal(adapter.nativeWide(() => { throw Error('ENOENT'); }), true);
  assert.equal(adapter.nativeWide(() => '{"enabled":true}'), true);
  assert.equal(adapter.nativeWide(() => '{"native16x9":false}'), false);
  assert.equal(adapter.nativeWide(() => 'broken'), true);
});

test('size rejection detection', () => {
  assert.equal(adapter.sizeRejected(http400("Invalid value: '1536x864'. Supported sizes are 1024x1024, 1024x1536, 1536x1024 and auto. (param size)")), true);
  assert.equal(adapter.sizeRejected(Object.assign(Error('bad'), { detail: { status: 400, body: { error: { param: 'size' } } } })), true);
  assert.equal(adapter.sizeRejected(http400('Your request was rejected by the safety system')), false);
  assert.equal(adapter.sizeRejected(Object.assign(Error('size'), { code: 'http_500' })), false);
});

test('thumbnails ask for 16:9 directly, other images keep 3:2', async () => {
  const t = setup();
  await t.render({ route: t.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(t.dir, 'a.jpg'), usageMeta: { category: 'thumbnails', operation: 'thumbnail-generate' } });
  await t.render({ route: t.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(t.dir, 'b.png'), usageMeta: { category: 'image_generation' } });
  assert.deepEqual(t.calls.map(c => c.size), ['1536x864', '1536x1024']);
  assert.equal(t.usage[0].meta.size, '1536x864');
});

test('thumbnail edit with a reference image sends the 16:9 size in the form', async () => {
  const t = setup();
  const ref = path.join(t.dir, 'ref.png'); fs.writeFileSync(ref, PNG);
  await t.render({ route: t.route, prompt: 'p', aspectRatio: '16:9', referenceImagePaths: [ref], destPath: path.join(t.dir, 'c.jpg'), usageMeta: { category: 'thumbnails' } });
  assert.equal(t.calls[0].url, 'https://api.openai.com/v1/images/edits');
  assert.equal(t.calls[0].size, '1536x864');
});

test('a size rejection is sent once more with 1536x1024; other errors are not retried', async () => {
  const t = setup({ fail: [http400("Invalid value: '1536x864'. Supported sizes are ... (param size)")] });
  const r = await t.render({ route: t.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(t.dir, 'd.jpg'), usageMeta: { category: 'thumbnails' } });
  assert.equal(r.model, 'gpt-image-2');
  assert.deepEqual(t.calls.map(c => c.size), ['1536x864', '1536x1024']);
  assert.ok(t.events.some(e => /refused size 1536x864/.test(e.message)));
  assert.equal(t.usage.length, 1); assert.equal(t.usage[0].meta.size, '1536x1024');

  const u = setup({ fail: [http400('safety system')] });
  await assert.rejects(u.render({ route: u.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(u.dir, 'e.jpg'), usageMeta: { category: 'thumbnails' } }), /safety/);
  assert.equal(u.calls.length, 1);

  const v = setup({ fail: [http400("Invalid size (param size)")] });
  await assert.rejects(v.render({ route: v.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(v.dir, 'f.png'), usageMeta: { category: 'image_generation' } }), /Invalid size/);
  assert.equal(v.calls.length, 1, 'the legacy size itself is never retried');
});

test('switch off keeps the old size for thumbnails', async () => {
  const t = setup({ wide: () => false });
  await t.render({ route: t.route, prompt: 'p', aspectRatio: '16:9', destPath: path.join(t.dir, 'g.jpg'), usageMeta: { category: 'thumbnails' } });
  assert.equal(t.calls[0].size, '1536x1024');
});
