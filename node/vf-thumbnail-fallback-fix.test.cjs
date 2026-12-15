'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('./vf-thumbnail-fallback-fix.cjs');

// Emulates index.mjs BS('thumbnails', rows, routingOrder) exactly (cloning #N instances + sorting)
function emulateBS(orderList) {
  return (_lane, rows) => {
    const out = [...rows];
    for (const id of orderList) {
      if (!mod.isInstanceRouteId(id)) continue;
      const base = mod.baseRouteId(id);
      const src = rows.find(r => r.id === base);
      if (src) out.push({ ...src, id });
    }
    return out
      .map((leg, index) => ({ leg, index, rank: orderList.indexOf(leg.id) }))
      .sort((a, b) => (a.rank < 0 ? Infinity : a.rank) - (b.rank < 0 ? Infinity : b.rank) || a.index - b.index)
      .map(x => x.leg);
  };
}

function makeTempKnob(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-thumb-fix-'));
  const file = path.join(dir, 'knob.json');
  if (obj !== undefined) fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('MYn wrapper injects openaiImages + openlux (+ #3/#2 clones) in exact routingOrder.thumbnails without duplicates', () => {
  const savedOrder = [
    'cliProxy',
    'openaiImages',
    'openlux',
    'openlux#3',
    'kieai-nb2',
    'kieai-nbpro',
    'openlux#2',
    'replicate-nb2',
    'replicate-nbpro',
    '69labs',
  ];
  const models = {
    'kieai-nb2': 'nano-banana-2-1',
    'kieai-nbpro': 'nano-banana-2',
    openaiImages: 'gpt-image-2',
    openlux: 'gpt-image-2',
    'openlux#3': 'gpt-image-2',
    'openlux#2': 'gpt-image-2-c',
  };
  const creds = {
    cliProxy: { apiKey: 'k-cli', baseUrl: 'https://cli.local' },
    openaiImages: { apiKey: 'k-oi' },
    openlux: { apiKey: 'k-ol' },
    kieai: { apiKey: 'k-kie' },
    replicate: null,
  };
  const origMYn = () => [
    { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'kieai-nb2', provider: 'kieai', model: 'nano-banana-2-1' },
    { id: 'kieai-nbpro', provider: 'kieai', model: 'nano-banana-2' },
  ];

  const wrapped = mod.wrapPipelineThumbnailRoutes(origMYn, {
    enabled: () => true,
    openluxEnabled: () => true,
    getCredential: name => creds[name] || null,
    order: emulateBS(savedOrder),
    readModel: (_lane, id) => models[id] || null,
  }, { getCfg: () => ({ ...mod.DEFAULTS, openaiImages: true }) });

  const routes = wrapped({ kieAvailable: true, replicateAvailable: false });
  assert.deepEqual(routes.map(r => r.id), [
    'cliProxy',
    'openaiImages',
    'openlux',
    'openlux#3',
    'kieai-nb2',
    'kieai-nbpro',
    'openlux#2',
  ]);
  assert.deepEqual(routes.map(r => `${r.provider}/${r.model}`), [
    'cli-proxy/gpt-image-2.5-flare',
    'openaiImages/gpt-image-2',
    'openlux/gpt-image-2',
    'openlux/gpt-image-2',
    'kieai/nano-banana-2-1',
    'kieai/nano-banana-2',
    'openlux/gpt-image-2-c',
  ]);
  assert.equal(routes[1].credential.apiKey, 'k-oi');
  assert.equal(routes[2].credential.apiKey, 'k-ol');
  assert.equal(routes[6].credential.apiKey, 'k-ol');
});

test('MYn wrapper does not duplicate pre-cloned #2 legs (e.g. cliProxy#2)', () => {
  const savedOrder = ['cliProxy', 'cliProxy#2', 'openaiImages', 'openlux', 'kieai-nb2'];
  // Original MYn already ran BS() and returned cliProxy#2
  const origMYn = () => [
    { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'cliProxy#2', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'kieai-nb2', provider: 'kieai', model: 'nano-banana-2-1' },
  ];
  const wrapped = mod.wrapPipelineThumbnailRoutes(origMYn, {
    enabled: () => true,
    openluxEnabled: () => true,
    getCredential: name => ({ apiKey: 'k-' + name }),
    order: emulateBS(savedOrder),
    readModel: () => null,
  }, { getCfg: () => ({ ...mod.DEFAULTS, openaiImages: true }) });

  const ids = wrapped({ kieAvailable: true }).map(r => r.id);
  assert.deepEqual(ids, ['cliProxy', 'cliProxy#2', 'openaiImages', 'openlux', 'kieai-nb2']);
});

test('MYn wrapper drops stock unconfigured replicate placeholders when openaiImages/openlux are configured', () => {
  const savedOrder = ['openaiImages', 'openlux', 'replicate-nb2', 'replicate-nbpro'];
  // Stock MYn pushes replicate-nb2/nbpro when cliProxy/kieai/69labs are all missing
  const origMYn = () => [
    { id: 'replicate-nb2', provider: 'replicate', model: 'google/nano-banana-2' },
    { id: 'replicate-nbpro', provider: 'replicate', model: 'google/nano-banana-pro' },
  ];
  const wrapped = mod.wrapPipelineThumbnailRoutes(origMYn, {
    enabled: () => true,
    openluxEnabled: () => true,
    getCredential: name => (name === 'openlux' ? { apiKey: 'k-ol' } : null),
    order: emulateBS(savedOrder),
    readModel: () => null,
  }, { knobFile: '/nonexistent/knob.json' });

  assert.deepEqual(wrapped({ kieAvailable: false, replicateAvailable: false }).map(r => r.id), ['openlux']);
  // When replicate IS available, it stays in the list
  assert.deepEqual(wrapped({ kieAvailable: false, replicateAvailable: true }).map(r => r.id), [
    'openlux',
    'replicate-nb2',
    'replicate-nbpro',
  ]);
});

test('MYn wrapper respects modEnabled(openaiImages)=false and modEnabled(thumbnailOpenlux)=false', () => {
  const savedOrder = ['cliProxy', 'openaiImages', 'openlux', 'kieai-nb2'];
  const origMYn = () => [
    { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'kieai-nb2', provider: 'kieai', model: 'nano-banana-2-1' },
  ];
  let oiOn = true;
  let olOn = false;
  const wrapped = mod.wrapPipelineThumbnailRoutes(origMYn, {
    enabled: () => oiOn,
    openluxEnabled: () => olOn,
    getCredential: name => ({ apiKey: 'k-' + name }),
    order: emulateBS(savedOrder),
    readModel: () => null,
  }, { getCfg: () => ({ ...mod.DEFAULTS, openaiImages: true }) });

  assert.deepEqual(wrapped({ kieAvailable: true }).map(r => r.id), ['cliProxy', 'openaiImages', 'kieai-nb2']);
  oiOn = false;
  assert.deepEqual(wrapped({ kieAvailable: true }).map(r => r.id), ['cliProxy', 'kieai-nb2']);
});

test('WFa studio wrapper deduplicates openlux#3 / openlux#2 and honors mod toggles', () => {
  const origWFa = () => [
    { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'openaiImages', provider: 'openaiImages', model: 'gpt-image-2' },
    { id: 'openlux', provider: 'openlux', model: 'gpt-image-2' },
    { id: 'openlux#3', provider: 'openlux', model: 'gpt-image-2' },
    { id: 'openlux#3', provider: 'openlux', model: 'gpt-image-2' },
    { id: 'kieai-nb2', provider: 'kieai', model: 'nano-banana-2-1' },
    { id: 'openlux#2', provider: 'openlux', model: 'gpt-image-2' },
    { id: 'openlux#2', provider: 'openlux', model: 'gpt-image-2' },
  ];
  let olOn = true;
  const stats = { wfaResolved: 0, wfaDeduped: 0, lastWfaRoutes: [] };
  const wrapped = mod.wrapStudioThumbnailRoutes(origWFa, {
    enabled: () => true,
    openluxEnabled: () => olOn,
  }, { knobFile: '/nonexistent/knob.json', stats });

  assert.deepEqual(wrapped().map(r => r.id), [
    'cliProxy',
    'openaiImages',
    'openlux',
    'openlux#3',
    'kieai-nb2',
    'openlux#2',
  ]);
  assert.equal(stats.wfaDeduped, 2);

  olOn = false;
  assert.deepEqual(wrapped().map(r => r.id), ['cliProxy', 'openaiImages', 'kieai-nb2']);
});

test('Oes emit wrapper downgrades ONLY non-fatal thumbnail skip errors to warn, never fatal/unrelated errors', async () => {
  const emitted = [];
  const origOes = async ({ emit }) => {
    // 1. Exact user message (em-dash)
    emit({
      level: 'error',
      step: 'thumbnails',
      message: 'Thumbnail variant hook_variant-3: every route failed \u2014 skipping without rewriting (All Nano Banana routes failed: ...)',
      data: { variantLabel: 'hook_variant-3', sensitive: false, failures: [] },
    });
    // 2. SFW retry skip message
    emit({
      level: 'error',
      step: 'thumbnails',
      message: 'Thumbnail variant hook_variant-2: generation failed again after SFW rewrite \u2014 skipping this variant (All Nano Banana routes failed: ...)',
    });
    // 3. Unrelated unexpected error in thumbnails -> MUST stay error
    emit({
      level: 'error',
      step: 'thumbnails',
      message: 'Thumbnail variant hook_variant-3 failed unexpectedly \u2014 skipping (Checkpoint artifact is missing)',
    });
    // 4. Step-level error -> MUST stay error
    emit({
      level: 'error',
      step: 'thumbnails',
      message: 'Thumbnail generation failed \u2014 keeping 0 completed thumbnail(s)',
    });
    // 5. Different step -> MUST stay error
    emit({
      level: 'error',
      step: 'render',
      message: 'Thumbnail variant hook_variant-3: every route failed \u2014 skipping without rewriting (wrong step)',
    });
    // 6. Info event -> untouched
    emit({
      step: 'thumbnails',
      message: 'Thumbnail completed on openlux (gpt-image-2).',
    });
    return null;
  };

  const wrappedOes = mod.wrapOesVariant(origOes, { knobFile: '/nonexistent/knob.json' });
  const res = await wrappedOes({ emit: ev => emitted.push(ev) });
  assert.equal(res, null);
  assert.equal(emitted.length, 6);
  assert.equal(emitted[0].level, 'warn');
  assert.equal(emitted[0].data.variantLabel, 'hook_variant-3');
  assert.equal(emitted[1].level, 'warn');
  assert.equal(emitted[2].level, 'error');
  assert.equal(emitted[3].level, 'error');
  assert.equal(emitted[4].level, 'error');
  assert.equal(emitted[5].level, undefined);
});

test('Oes wrapper never swallows pauseRun or thrown errors', async () => {
  const pauseErr = Object.assign(new Error('paused by budget'), { pauseRun: true });
  const origOes = async () => { throw pauseErr; };
  const wrappedOes = mod.wrapOesVariant(origOes, { knobFile: '/nonexistent/knob.json' });
  await assert.rejects(wrappedOes({ emit: () => {} }), err => err === pauseErr);
});

test('install() + uninstall() + live JSON knob are 100% reversible', async () => {
  const knob = makeTempKnob({ enabled: true, injectFallbackRoutes: true, downgradeSkipErrorToWarn: true });
  try {
    let curMYn = () => [{ id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' }];
    let curWFa = () => [
      { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
      { id: 'openlux#2', provider: 'openlux', model: 'gpt-image-2' },
      { id: 'openlux#2', provider: 'openlux', model: 'gpt-image-2' },
    ];
    let curOes = async ({ emit }) => {
      emit({
        level: 'error',
        step: 'thumbnails',
        message: 'Thumbnail variant hook_variant-3: every route failed \u2014 skipping without rewriting (boom)',
      });
      return null;
    };
    const origMYn = curMYn;
    const origWFa = curWFa;
    const origOes = curOes;
    let fakeNow = 10000;

    const api = mod.install({
      getMYn: () => curMYn,
      setMYn: fn => { curMYn = fn; },
      getWFa: () => curWFa,
      setWFa: fn => { curWFa = fn; },
      getOes: () => curOes,
      setOes: fn => { curOes = fn; },
      deps: {
        enabled: () => true,
        openluxEnabled: () => true,
        getCredential: name => (name === 'openlux' ? { apiKey: 'k-ol' } : null),
        order: emulateBS(['cliProxy', 'openlux', 'openlux#2']),
        readModel: () => 'gpt-image-2',
      },
      knobFile: knob.file,
      now: () => fakeNow,
      publishGlobal: false,
    });

    assert.equal(api.active, true);
    assert.equal(api.mynPatched, true);
    assert.equal(api.wfaPatched, true);
    assert.equal(api.oesPatched, true);

    assert.deepEqual(curMYn().map(r => r.id), ['cliProxy', 'openlux', 'openlux#2']);
    assert.deepEqual(curWFa().map(r => r.id), ['cliProxy', 'openlux#2']);

    const seen = [];
    await curOes({ emit: ev => seen.push(ev) });
    assert.equal(seen[0].level, 'warn');
    assert.equal(api.stats.errorDowngraded, 1);

    // Disable via hot knob after 5s cache expiry
    fs.writeFileSync(knob.file, JSON.stringify({ enabled: false }), 'utf8');
    fakeNow += 6000;
    assert.deepEqual(curMYn().map(r => r.id), ['cliProxy']);
    assert.deepEqual(curWFa().map(r => r.id), ['cliProxy', 'openlux#2', 'openlux#2']);
    await curOes({ emit: ev => seen.push(ev) });
    assert.equal(seen[1].level, 'error');

    // Uninstall restores exact original function identities
    assert.equal(api.uninstall(), true);
    assert.equal(api.active, false);
    assert.equal(curMYn, origMYn);
    assert.equal(curWFa, origWFa);
    assert.equal(curOes, origOes);
    assert.equal(api.uninstall(), false);
  } finally {
    knob.cleanup();
  }
});

test('attachGuard() wraps guard.wrapVariant idempotently so future restarts keep warn downgrade', async () => {
  const emitted = [];
  const guard = {
    wrapVariant(orig) {
      return async args => orig(args);
    },
  };
  mod.attachGuard(guard, { knobFile: '/nonexistent/knob.json' });
  mod.attachGuard(guard, { knobFile: '/nonexistent/knob.json' }); // idempotent
  const wrapped = guard.wrapVariant(async ({ emit }) => {
    emit({
      level: 'error',
      step: 'thumbnails',
      message: 'Thumbnail variant hook_variant-3: every route failed \u2014 skipping without rewriting (test)',
    });
    return null;
  });
  await wrapped({ emit: ev => emitted.push(ev) });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, 'warn');
});

test('v2: OpenAI direct route stays out by default, Openlux defaults to 2.5 flare before Kie', () => {
  const wrapped = mod.wrapPipelineThumbnailRoutes(() => [
    { id: 'cliProxy', provider: 'cli-proxy', model: 'gpt-image-2.5-flare' },
    { id: 'kieai-nb2', provider: 'kieai', model: 'nano-banana-2-1' },
  ], {
    enabled: () => true,
    openluxEnabled: () => true,
    getCredential: name => ({ apiKey: 'k-' + name }),
    order: emulateBS(['cliProxy', 'openaiImages', 'openlux', 'kieai-nb2']),
    readModel: () => null,
  }, { knobFile: '/nonexistent/knob.json' });
  assert.deepEqual(wrapped({}).map(r => `${r.id}/${r.model}`), ['cliProxy/gpt-image-2.5-flare', 'openlux/gpt-image-2.5-flare', 'kieai-nb2/nano-banana-2-1']);
});

function imageHarness(cfg = {}, respond = async () => ({ data: [] })) {
  const sent = [];
  const http = async (url, g) => { sent.push(g.form ? g.form.get('size') : 'json'); return respond(sent.length); };
  const render = async a => {
    const form = new FormData(); form.append('size', a.aspectRatio === '9:16' ? '1024x1536' : '1536x1024');
    await new Promise(r => setImmediate(r));
    return w.http(a.url || 'https://api.openlux.ai/v1/images/edits', a.json ? { json: {} } : { form });
  };
  const stats = {}; for (const k of ['native16x9', 'sizeRefused', 'openluxImages', 'openluxFailed']) stats[k] = 0;
  const w = mod.wrapOpenluxThumbnailSize({ render, http }, { getCfg: () => ({ ...mod.DEFAULTS, ...cfg }), stats });
  return { w, sent, stats };
}
const OLX = { route: { provider: 'openlux' }, aspectRatio: '16:9', usageMeta: { category: 'thumbnails' } };

test('v2: only 16:9 Openlux thumbnails with a reference image ask for 1536x864', async () => {
  const { w, sent, stats } = imageHarness();
  await Promise.all([w.render(OLX), w.render({ ...OLX, usageMeta: { category: 'image_generation' } })]);
  await w.render({ ...OLX, aspectRatio: '9:16' });
  await w.render({ ...OLX, route: { provider: 'surplus' } });
  await w.render({ ...OLX, url: 'https://api.other.test/v1/images/edits' });
  await w.render({ ...OLX, json: true });
  assert.deepEqual(sent.slice(0, 2).sort(), ['1536x1024', '1536x864']);
  assert.deepEqual(sent.slice(2), ['1024x1536', '1536x1024', '1536x1024', 'json']);
  assert.equal(stats.native16x9, 1);
  const off = imageHarness({ native16x9: false }); await off.w.render(OLX); assert.deepEqual(off.sent, ['1536x1024']);
});

test('v2: a refused size is sent once more with the stock size, other errors pass through', async () => {
  const bad = (code, message) => Object.assign(new Error(message), { code, detail: { status: Number(code.slice(5)) } });
  const a = imageHarness({}, async n => { if (n === 1) throw bad('http_400', 'invalid size 1536x864'); return { ok: 1 }; });
  assert.deepEqual(await a.w.render(OLX), { ok: 1 });
  assert.deepEqual(a.sent, ['1536x864', '1536x1024']); assert.equal(a.stats.sizeRefused, 1);
  for (const e of [bad('http_400', 'content policy'), bad('http_500', 'size server error')]) {
    const b = imageHarness({}, async () => { throw e; });
    await assert.rejects(b.w.render(OLX), err => err === e); assert.equal(b.sent.length, 1); assert.equal(b.stats.openluxFailed, 1);
  }
});

test('v2: install() wires and restores the image functions', () => {
  const orig = { render: async () => 1, http: async () => 2 }; let cur = orig;
  const api = mod.install({ getImage: () => cur, setImage: o => { cur = o; }, knobFile: '/nonexistent/knob.json', publishGlobal: false });
  assert.equal(api.imagePatched, true); assert.notEqual(cur.render, orig.render);
  api.uninstall(); assert.equal(cur, orig);
});
