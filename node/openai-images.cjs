const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ID = 'openaiImages';
const MODEL = 'gpt-image-2';
// vf-custom:openai-images-v2 (2026-11-13): OpenAI rejects background "transparent" on gpt-image-2
// ("Transparent background is not supported for this model"; 622 such failures in 48 h, each one
// fell back to fal). gpt-image-2.5-flare supports it natively, so transparent requests use that model.
const TRANSPARENT_MODEL = 'gpt-image-2.5-flare';
const VERSION = 'openai-images-v4';
// vf-custom:openai-images-v4 (2026-12-19, owner: "Openai original macht aus irgendeinem grund normale gpt 2 image statt 2.5 fixe
// das"): edits with reference images kept gpt-image-2 (v3 knob editModel; 1054 edits, never one on 2.5). Knob key
// "editModelTry": "gpt-image-2.5-flare" sends edits with 2.5 first; if OpenAI refuses that model for edits (400/404 naming the
// model) the same edit is sent once more with editModel (gpt-image-2) and 2.5 edits pause for 6 h. No extra paid call otherwise.
// vf-custom:openai-images-v3 (2026-12-17, owner: "Finde den weg das umzustellen! Auf 2.5"): the model of a request that is
// not transparent comes from /data/runtime/vf-openai-images.json {"model", "editModel"} (read per request; allowed ids:
// gpt-image-2, gpt-image-2.5-flare). "model" = generations without a reference image (scene images, thumbnails),
// "editModel" = edits with reference images. No file or an unknown id = gpt-image-2, exactly as v2.
const MODEL_KNOB = '/data/runtime/vf-openai-images.json';
const ALLOWED_MODELS = new Set([MODEL, TRANSPARENT_MODEL]);
function chosenModels(read = file => require('node:fs').readFileSync(file, 'utf8')) {
  try {
    const knob = JSON.parse(read(process.env.VF_OPENAI_IMAGES_KNOB || MODEL_KNOB)) || {};   // env: tests only
    return { model: ALLOWED_MODELS.has(knob.model) ? knob.model : MODEL, editModel: ALLOWED_MODELS.has(knob.editModel) ? knob.editModel : MODEL,
      editModelTry: ALLOWED_MODELS.has(knob.editModelTry) ? knob.editModelTry : null };
  } catch { return { model: MODEL, editModel: MODEL, editModelTry: null }; }
}
const BASE = 'https://api.openai.com/v1';
const IMAGE_LIMIT = 20 * 1024 * 1024;
// vf-custom:openai-images-thumb16x9 (2026-11-23, owner: "eigentlich sollte ja direkt 16:9 generiert werden koennen ...
// Stell das einfach um"): thumbnails asked for 1536x1024 (3:2) and the app then centre-cropped to 16:9, cutting the top
// and bottom strips (all 93 thumbnails on this route since 20.11.; headline text at the edge was cut off). gpt-image-2
// accepts free WIDTHxHEIGHT sizes (edges multiple of 16), so thumbnails now ask for 1536x864. If OpenAI rejects the
// size, the same call is sent once more with 1536x1024. Off: "native16x9": false in /data/runtime/vf-thumbnail-guard.json.
const LEGACY_SIZE = '1536x1024';
const THUMB_WIDE_SIZE = '1536x864';
const THUMB_KNOB = '/data/runtime/vf-thumbnail-guard.json';

function nativeWide(read = file => require('node:fs').readFileSync(file, 'utf8')) {
  try { return JSON.parse(read(THUMB_KNOB))?.native16x9 !== false; } catch { return true; }
}

function sizeFor(aspectRatio, { thumbnail = false, wide = true } = {}) {
  if (aspectRatio === '9:16') return '1024x1536';
  if (aspectRatio === '1:1') return '1024x1024';
  if ((aspectRatio === '16:9' || aspectRatio == null) && thumbnail && wide) return THUMB_WIDE_SIZE;
  return LEGACY_SIZE;
}

function sizeRejected(error) {
  const status = Number(error?.detail?.status ?? error?.status ?? /^http_(\d+)$/.exec(error?.code || '')?.[1]);
  if (status !== 400) return false;
  let text = String(error?.message || '');
  try { text += ' ' + JSON.stringify(error?.detail || {}); } catch { /* detail is optional */ }
  return /size|dimension|resolution|width|height/i.test(text);
}

// v4: OpenAI refused the model itself (not the size) -> 400/404 whose text names the model
function modelRejected(error) {
  const status = Number(error?.detail?.status ?? error?.status ?? /^http_(\d+)$/.exec(error?.code || '')?.[1]);
  if (status !== 400 && status !== 404) return false;
  let text = String(error?.message || '');
  try { text += ' ' + JSON.stringify(error?.detail || {}); } catch { /* detail is optional */ }
  return /model/i.test(text) && !/size|dimension|resolution|width|height/i.test(text);
}
const editTry = { offUntil: 0, tried: 0, refused: 0 };

function failure(message, terminal = false) {
  return Object.assign(Error(message), { provider: ID, code: 'openai_image_contract', noRetry: true, ...(terminal ? { noFallback: true } : {}) });
}

function imageType(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function wrapImageRoutes(original, { getCredential, order, enabled = () => true }) {
  return function (model, options = {}) {
    const rows = original.call(this, model, options);
    if (!enabled()) return rows;
    const pipeline = options.referenceImagePaths?.length || options.referenceImageUrls?.length ? 'refedits' : 'images';
    const credential = getCredential(ID, pipeline);
    if (!credential?.apiKey) return rows;
    return order(pipeline, [...rows.filter(row => row.id !== ID), { id: ID, provider: ID, model: MODEL, credential }]);
  };
}

function wrapThumbnailRoutes(original, { getCredential, order, readModel, enabled = () => true, openluxEnabled = () => true }) {
  return function (options) {
    const rows = original.call(this, options);
    if (!enabled()) return rows;
    const extra = [];
    for (const id of [ID, 'openlux']) {
      if (id === 'openlux' && !openluxEnabled()) continue;
      const credential = getCredential(id, 'thumbnails');
      if (!credential?.apiKey) continue;
      extra.push({ id, provider: id, model: id === ID ? MODEL : readModel?.('thumbnails', id) || MODEL, credential });
    }
    return order('thumbnails', [...rows.filter(row => !extra.some(item => item.id === row.id)), ...extra]);
  };
}

function createOpenAIImagesRenderer({ request, download, recordUsage, emit = () => {}, wide = nativeWide, models = chosenModels }) {
  if (typeof request !== 'function' || typeof download !== 'function' || typeof recordUsage !== 'function') throw Error('Native image dependencies required');
  return async function render(args) {
    const { route, prompt, aspectRatio = '16:9', destPath, jobId = null, usageMeta = {}, signal } = args;
    if (route?.provider !== ID || (route.model !== MODEL && route.model !== TRANSPARENT_MODEL)) throw failure('Direct OpenAI images only supports gpt-image-2 and gpt-image-2.5-flare');
    const hasReferences = (Array.isArray(args.referenceImagePaths) ? args.referenceImagePaths.length : 0)
      + (Array.isArray(args.referenceImageUrls) ? args.referenceImageUrls.length : 0) > 0;
    const pick = route.model === MODEL ? models() : null;
    let model = args.background === 'transparent' ? TRANSPARENT_MODEL : pick ? (hasReferences ? pick.editModel : pick.model) : route.model;
    // v4: edits try the knob's editModelTry first, editModel stays the fallback
    const fallbackModel = args.background !== 'transparent' && pick && hasReferences && pick.editModelTry && pick.editModelTry !== model
      && Date.now() >= editTry.offUntil ? model : null;
    if (fallbackModel) { model = pick.editModelTry; editTry.tried += 1; }
    const key = route.credential?.apiKey;
    if (!key) throw failure('OpenAI Images credential is not configured');
    signal?.throwIfAborted();
    const paths = args.referenceImagePaths || [], urls = args.referenceImageUrls || [];
    if (!Array.isArray(paths) || !Array.isArray(urls) || paths.length + urls.length > 16) throw failure('OpenAI Images accepts at most16 reference images');
    // Thumbnail Studio also puts its avatar HTTPS reference in the paths array.
    const local = paths.filter(value => !/^https?:\/\//i.test(value));
    const remote = [...paths.filter(value => /^https?:\/\//i.test(value)), ...urls];
    const quality = args.variant || args.quality || 'high';
    if (!['low', 'medium', 'high', 'auto'].includes(quality)) throw failure('Invalid gpt-image-2 quality');
    let size = sizeFor(aspectRatio, { thumbnail: usageMeta?.category === 'thumbnails', wide: wide() });
    const extension = path.extname(destPath).toLowerCase();
    const outputFormat = args.outputFormat || (['.jpg', '.jpeg'].includes(extension) ? 'jpeg' : extension === '.webp' ? 'webp' : 'png');
    if (!['png', 'jpeg', 'webp'].includes(outputFormat)) throw failure('Unsupported OpenAI image output format');
    if (args.background === 'transparent' && outputFormat === 'jpeg') throw failure('Transparent images require PNG or WebP');
    const parent = path.resolve(path.dirname(destPath));
    await fs.mkdir(parent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(parent, '.openai-images-'));
    let submitted = false, received = false;
    try {
      const references = [...local];
      for (let i = 0; i < remote.length; i++) {
        if (new URL(remote[i]).protocol !== 'https:') throw failure('Reference URLs must use HTTPS');
        const target = path.join(directory, 'reference-' + i);
        await download(remote[i], target, { provider: ID, maxBytes: IMAGE_LIMIT, ...(signal ? { signal } : {}) });
        references.push(target);
      }
      const build = async sizeValue => {
        const fields = { model, prompt, n: 1, size: sizeValue, quality, output_format: outputFormat, ...(args.background ? { background: args.background } : {}) };
        const options = {
          method: 'POST', headers: { Authorization: 'Bearer ' + key, 'X-Client-Request-Id': randomUUID() },
          provider: ID, logBody: false, timeoutMs: 300000, maxResponseBytes: 80 * 1024 * 1024, ...(signal ? { signal } : {}),
        };
        if (references.length) {
          const form = new FormData();
          for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
          for (const reference of references) {
            const stat = await fs.stat(reference);
            if (!stat.isFile() || stat.size < 1 || stat.size > IMAGE_LIMIT) throw failure('Reference image size/type is invalid');
            const bytes = await fs.readFile(reference), type = imageType(bytes);
            if (!type) throw failure('Reference image must be PNG, JPEG or WebP');
            form.append('image[]', new Blob([bytes], { type }), path.basename(reference));
          }
          options.form = form;
        } else options.json = fields;
        return options;
      };
      const url = BASE + '/images/' + (references.length ? 'edits' : 'generations');
      let options = await build(size);
      signal?.throwIfAborted();
      submitted = true;
      const send = async () => {
        try { return await request(url, options); } catch (error) {
          if (!fallbackModel || model === fallbackModel || !modelRejected(error)) throw error;
          editTry.refused += 1; editTry.offUntil = Date.now() + 6 * 3600000;
          emit({ jobId, level: 'warn', step: usageMeta.category === 'thumbnails' ? 'thumbnails' : 'image_generation',
            message: `OpenAI refused ${model} for an edit - sending it once more with ${fallbackModel} (2.5 edits paused 6 h).`, data: { provider: ID, model, fallbackModel } });
          model = fallbackModel;
          options = await build(size);
          signal?.throwIfAborted();
          return await request(url, options);
        }
      };
      let result;
      try {
        result = await send();
      } catch (error) {
        if (size === LEGACY_SIZE || !sizeRejected(error)) throw error;
        emit({ jobId, level: 'warn', step: usageMeta.category === 'thumbnails' ? 'thumbnails' : 'image_generation',
          message: `OpenAI refused size ${size} - sending the image once more with ${LEGACY_SIZE}.`, data: { provider: ID, model, size } });
        size = LEGACY_SIZE;
        options = await build(size);
        signal?.throwIfAborted();
        result = await send();
      }
      received = true;
      recordUsage({ jobId, provider: ID, model, unit: 'images', quantity: 1, variant: quality,
        meta: { ...usageMeta, endpoint: references.length ? 'edits' : 'generations', referenceCount: references.length, size,
          openaiUsage: result?.usage || null, costSource: 'configured-image-rate' } });
      if (result?.data?.length !== 1 || typeof result.data[0]?.b64_json !== 'string') throw failure('OpenAI completed without one image', true);
      const bytes = Buffer.from(result.data[0].b64_json, 'base64'), type = imageType(bytes);
      if (!type || bytes.length < 100 || bytes.length > 60 * 1024 * 1024 || type !== 'image/' + outputFormat) throw failure('Invalid OpenAI image output', true);
      const staged = path.join(directory, 'result.' + outputFormat);
      await fs.writeFile(staged, bytes, { flag: 'wx' });
      signal?.throwIfAborted();
      await fs.rename(staged, destPath);
      emit({ jobId, step: usageMeta.category === 'thumbnails' ? 'thumbnails' : 'image_generation',
        message: 'Image completed on OpenAI directly (' + model + ').',
        data: { provider: ID, model, operation: usageMeta.operation || null, referenceCount: references.length, quality } });
      return { provider: ID, model };
    } catch (error) {
      if (typeof error.message === 'string') error.message = error.message.split(key).join('[redacted]');
      if (received || submitted && !Number.isFinite(Number(error?.detail?.status || /^http_(\d+)$/.exec(error?.code || '')?.[1]))) {
        error.noFallback = true;
        error.noRetry = true;
      }
      throw error;
    } finally {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  };
}

module.exports = { ID, MODEL, TRANSPARENT_MODEL, VERSION, MODEL_KNOB, ALLOWED_MODELS, chosenModels, LEGACY_SIZE, THUMB_WIDE_SIZE, sizeFor, sizeRejected, nativeWide, modelRejected, editTry,
  createOpenAIImagesRenderer, wrapImageRoutes, wrapThumbnailRoutes };
