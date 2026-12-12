import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import {AsyncLocalStorage} from 'node:async_hooks';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {patchBundle} from '../node/home-graphics/motion-offload/install.mjs';
import {configureMotion, renderOverlay} from '../node/home-graphics/motion-offload/binding.mjs';

const stock = fs.readFileSync(path.resolve(process.env.VF_ALPHA_STOCK ??
  'scratch/vf-update-20261209/stock-new.mjs'), 'utf8');
const modulePath = './vf-custom/home-graphics/motion-offload/binding.mjs';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const extract = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('lease fields checked by binding come from the actual stock scheduler grant, not a test-only schema', () => {
  const scheduler = extract(stock, 'async function umc(', 'function dmc(');
  assert.ok(scheduler.includes('k={lane:s,jobId:e,job:c,scoring:s==="vision"||x.scoring===!0,checkAbort:u,resourceKey:a,priority:E,boosted:!!T?.boosted,oneOffPass:!!T?.oneOffPass,finishingBoost:!!T?.finishingBoost,cooldownProbe:!!T?.cooldownProbe,opKey:x.segmentType||null,quality:x.quality||null,signal:AbortSignal.any([p,Fn(),C.signal].filter(Boolean)),controller:C,closed:!1,chunkId:x.chunkId,segmentId:x.segmentId,parked:!1,released:!1}'));
  assert.ok(scheduler.includes('U.set(s,k)'));
  assert.ok(scheduler.includes('Mhe.run({jobId:e,lanes:B,leases:U},'));
  assert.ok(stock.includes('function mH(e){return e==="fflow"?"ffmpeg":Shc.has(e)?"render":e}'));
});

test('pinned stock gets exactly one opaque and one original $Ie alpha call, no other native edits', () => {
  assert.equal(digest(stock), 'b69cbe28680b15cb7151e5ed36e9f78e2e33c0c075652adae29215023a3e85af');
  const result = patchBundle(stock, modulePath);
  assert.equal(result.split('await __vfMotion.render(').length, 2);
  assert.equal(result.split('await __vfMotion.renderOverlay(').length, 2);
  assert.equal(result.split('import*as __vfMotion from ').length, 2);
  const originalOverlay = extract(stock, 'async function $Ie(', 'function Xlo(');
  const patchedOverlay = extract(result, 'async function $Ie(', 'function Xlo(');
  const call = 'await e.frameshift.render(';
  const prefix = patchedOverlay.slice(patchedOverlay.indexOf('await __vfMotion.renderOverlay('),
    patchedOverlay.indexOf('{compositionHtml:Wlo(t)'));
  assert.equal(patchedOverlay.replace(prefix, call), originalOverlay);
  const originalOpaque = extract(stock, 'async function XSo(', 'function N3s(');
  const patchedOpaque = extract(result, 'async function XSo(', 'function N3s(');
  assert.equal(result.slice(result.indexOf('\n') + 1).replace(patchedOverlay, originalOverlay)
    .replace(patchedOpaque, originalOpaque), stock);
  const check = spawnSync(process.execPath, ['--check', '--input-type=module'],
    {input: result, encoding: 'utf8', windowsHide: true});
  assert.equal(check.status, 0, check.stderr);
});

test('cold installer is strictly idempotent', () => {
  const once = patchBundle(stock, modulePath);
  assert.equal(patchBundle(once, modulePath), once);
});

test('exact existing Home queue lease metadata upgrades without weakening native lease guards', () => {
  const installed=patchBundle(stock,modulePath);
  const native='priority:E,boosted:!!T?.boosted,oneOffPass:';
  const owned='priority:E,boosted:T?.homeScope||!!T?.boosted,oneOffPass:';
  const source=installed.replace(native,owned)+'\n/* vf-custom:independent-home-queue-k5 */';
  assert.equal(patchBundle(source,modulePath),source);
  assert.throws(()=>patchBundle(source.replace('/* vf-custom:independent-home-queue-k5 */',''),modulePath),/lease anchors/);
  assert.throws(()=>patchBundle(source.replace('segmentId:x.segmentId,parked:!1,released:!1}', 'segmentId:x.segmentId,parked:!1,released:!0}'),modulePath),/lease anchors/);
});

test('exact earlier opaque-only installation upgrades once', () => {
  const anchor = 'await t.render({compositionHtml:FNe(n.html,o)';
  const replacement = 'await __vfMotion.render(t.render.bind(t),{jobId:r,licensedJobId:jE(),getScope:()=>Mhe.getStore(),lane:mH("frameshift"),checkAbort:()=>Js.get(r)?.checkAbort?.(),isAborted:()=>e.isJobAborted(r),outerSignal:Fn(),duration:o},{compositionHtml:FNe(n.html,o)';
  const legacy = 'import*as __vfMotion from ' + JSON.stringify(modulePath) + ';\n' + stock.replace(anchor, replacement);
  const upgraded = patchBundle(legacy, modulePath);
  assert.equal(upgraded, patchBundle(stock, modulePath));
  assert.equal(patchBundle(upgraded, modulePath), upgraded);
});

test('stock hash, namespace, module and installed callsite drift all fail closed', () => {
  const installed = patchBundle(stock, modulePath);
  for (const source of [stock + '\n', stock.replace('format:"mov"', 'format:"mp4"'),
    installed.replace('renderOverlay(', 'renderOverlayOther('),
    installed.replace('kind:"frameshift-alpha-v1"', 'kind:"other"'),
    installed.replace('assets:c,fps:sue,resolution:Evs', 'assets:c,fps:25,resolution:Evs'), installed.replace('__vfMotion.render(', '__vfMotion.other(')]) {
    assert.throws(() => patchBundle(source, modulePath), /changed|drift|boundary|hash/i);
  }
  assert.throws(() => patchBundle(installed, './other.mjs'), /changed|drift|boundary|hash/i);
});

test('installed native license, ALS, cancel and lane anchors remain mandatory', () => {
  const installed = patchBundle(stock, modulePath);
  for (const [from, to] of [
    ['function jE(){return uKr.getStore()?.jobId||null}', 'function jE(){return "job"}'],
    ['Fn=()=>jBr.getStore()', 'Fn=()=>null'], ['Mhe=new tHo', 'Mhe=new Map'],
    ['Js=new Map', 'Js=otherJobs'], ['isJobAborted:Rmc', 'isJobAborted:()=>false'],
    ['segmentId:x.segmentId,parked:!1,released:!1}', 'segmentId:x.segmentId,parked:!0,released:!1}'],
    ['function mH(e){return e==="fflow"?"ffmpeg":Shc.has(e)?"render":e}', 'function mH(e){return e}'],
  ]) {
    assert.throws(() => patchBundle(installed.replace(from, to), modulePath), /anchor|changed|drift/i);
  }
});

test('already-patched bundle preserves independent hooks outside both guarded renderer bodies', () => {
  const independent = '/* independent existing custom hook */\n';
  const installed = independent + patchBundle(stock, modulePath) + independent;
  assert.equal(patchBundle(installed, modulePath), installed);
  const overlay = extract(stock, 'async function $Ie(', 'function Xlo(');
  const fullOverlay = extract(installed, 'async function $Ie(', 'function Xlo(');
  const legacy = installed.replace(fullOverlay, overlay);
  assert.equal(patchBundle(legacy, modulePath), installed);
  assert.throws(() => patchBundle(legacy.replace('resolution:Evs,format:"mov"', 'resolution:Evs,format:"mp4"'), modulePath), /changed|drift|boundary|hash/i);
});

const helper = new URL('../helpers/graphics-install.mjs', import.meta.url);
const mapSource = 'import { renderMapOffload } from "./hook.mjs";\nfunction render(){return renderMapOffload(renderCartograph,{});}';
function helperFixture(source, map = mapSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-alpha-install-'));
  const bundle = path.join(dir, 'index.mjs'), mapFile = path.join(dir, 'map.js');
  fs.writeFileSync(bundle, source);
  fs.writeFileSync(mapFile, map);
  return {bundle, mapFile, run: () => spawnSync(process.execPath, [fileURLToPath(helper), bundle, mapFile],
    {encoding: 'utf8', windowsHide: true}), cleanup: () => fs.rmSync(dir, {recursive: true, force: true})};
}

test('real graphics CLI installs cold, upgrades import-present legacy and reruns without duplication', () => {
  const full = patchBundle(stock, modulePath);
  const nativeOverlay = extract(stock, 'async function $Ie(', 'function Xlo(');
  const boundOverlay = extract(full, 'async function $Ie(', 'function Xlo(');
  for (const source of [stock, full.replace(boundOverlay, nativeOverlay), full]) {
    const f = helperFixture(source);
    try {
      let result = f.run();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(f.bundle, 'utf8'), full);
      result = f.run();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(f.bundle, 'utf8'), full);
      assert.equal(fs.readFileSync(f.mapFile, 'utf8'), mapSource);
    } finally { f.cleanup(); }
  }
});

test('graphics CLI rejects drift without touching either input, including map failure during upgrade', () => {
  const full = patchBundle(stock, modulePath);
  const nativeOverlay = extract(stock, 'async function $Ie(', 'function Xlo(');
  const boundOverlay = extract(full, 'async function $Ie(', 'function Xlo(');
  for (const [source, map] of [[full.replace('kind:"frameshift-alpha-v1"', 'kind:"other"'), mapSource],
    [full.replace(boundOverlay, nativeOverlay), mapSource.replace('return renderMapOffload(', 'return other(')]]) {
    const f = helperFixture(source, map);
    try {
      assert.notEqual(f.run().status, 0);
      assert.equal(fs.readFileSync(f.bundle, 'utf8'), source);
      assert.equal(fs.readFileSync(f.mapFile, 'utf8'), map);
    } finally { f.cleanup(); }
  }
});

test('exact patched $Ie executes only inside caller lease and preserves every native option and return path', async () => {
  const source = patchBundle(stock, modulePath);
  const als = new AsyncLocalStorage();
  const signal = new AbortController().signal;
  const scheduler = extract(stock, 'async function umc(', 'function dmc(');
  const grantStart = scheduler.indexOf('k={lane:s,jobId:e,'), grantEnd = scheduler.indexOf('released:!1}', grantStart);
  assert.ok(grantStart >= 0 && grantEnd > grantStart);
  const lease = vm.runInNewContext('(' + scheduler.slice(grantStart + 2, grantEnd + 'released:!1}'.length) + ')',
    {s: 'render', e: 'job', c: {}, x: {}, u: () => {}, a: 'frameshift', E: 'priority', T: {}, p: signal,
      Fn: () => signal, C: new AbortController(), AbortSignal});
  const scope = {jobId: 'job', lanes: new Set(['render']), leases: new Map([['render', lease]])};
  let context, received, receiver, checks = 0, schedulerCalls = 0;
  const provider = {render(options) { receiver = this; received = options; return {ignored: true}; }};
  const env = {Lat: {mkdirSync() {}}, MIe: path, Vlo: () => [{filename: 'font.woff2', localPath: 'font'}],
    sue: 24, Evs: '1920x1080', Svs: 300000, jE: () => 'job', Mhe: als, mH: () => 'render',
    Wlo: vm.runInNewContext('(' + extract(stock, 'function Wlo(', 'var Pat=') + ')', {Zer: () => ({css: ''})}),
    Js: new Map([['job', {checkAbort() { checks++; }}]]),
    Oe: {isJobAborted: () => false, run() { schedulerCalls++; throw Error('must not acquire another lease'); }},
    Fn: () => signal, __vfMotion: {renderOverlay: async (native, ctx, options) => {
      context = ctx;
      assert.equal(als.getStore(), scope);
      return native(options);
    }}};
  const oa = vm.runInNewContext('(' + extract(source, 'async function $Ie(', 'function Xlo(') + ')', env);
  const za = vm.runInNewContext('(' + extract(stock, 'function Ju(', 'function kuo(') + ')',
    {H: (n, digits = 2) => Number(n).toFixed(digits), zv: 1920, oA: 1080, Axs: ''});
  const markup = za({durationSec: 3.294, body: '<p>Original</p>'});
  assert.ok(markup.includes('data-duration="3.29"'));
  const extra = {filename: 'hero.png', localPath: 'hero'};
  const output = await als.run(scope, () => oa({providers: {frameshift: provider}, html: markup,
    movPath: 'ORIGINAL.mov', workDir: 'original-work', extraAssets: [extra], signal,
    timeoutMs: 123456, renderTuning: {workers: 3, quality: 'high'}}));
  assert.equal(output, 'ORIGINAL.mov');
  assert.equal(receiver, provider);
  assert.equal(received.compositionHtml, markup);
  assert.equal(received.assets.length, 2);
  assert.equal(received.assets[1], extra);
  assert.equal(received.fps, 24);
  assert.equal(received.resolution, '1920x1080');
  assert.equal(received.format, 'mov');
  assert.equal(received.targetPath, output);
  assert.equal(received.workDir, path.join('original-work', 'frameshift'));
  assert.equal(received.timeoutMs, 123456);
  assert.equal(received.signal, signal);
  assert.equal(received.workers, 3);
  assert.equal(received.quality, 'high');
  assert.equal(context.kind, 'frameshift-alpha-v1');
  assert.equal(context.jobId, 'job');
  assert.equal(context.licensedJobId, 'job');
  assert.equal(context.getLicensedJobId(), 'job');
  assert.equal(context.getScope(), undefined);
  assert.equal(context.outerSignal, signal);
  assert.equal(context.lane, 'render');
  als.run(scope, () => context.checkAbort());
  assert.equal(checks, 1);
  assert.equal(context.isAborted(), false);
  assert.equal(schedulerCalls, 0);

  // Execute the exact stock-generated header and context through the real binding, not just the spy.
  let remote = 0;
  env.Vlo = () => [];
  env.__vfMotion.renderOverlay = renderOverlay;
  configureMotion({getSettings: () => ({homeMotion: true}), getToken: () => 'test',
    endpoint: 'http://127.0.0.1:1', contract: 'stock-oa-test',
    fetchImpl: async () => { remote++; throw Error('offline'); }});
  try {
    const input = {providers: {frameshift: provider}, html: za({durationSec: 3.4}),
      movPath: path.join(os.tmpdir(), 'vf-oa-native-unused.mov'), workDir: os.tmpdir(), signal};
    assert.equal(await als.run(scope, () => oa(input)), input.movPath);
    assert.equal(remote, 1);
    assert.equal(received.compositionHtml, input.html);
    assert.equal(received.format, 'mov');
    assert.equal(schedulerCalls, 0);
    remote = 0;
    assert.equal(await oa(input), input.movPath);
    assert.equal(remote, 0, '$Ie callers which acquire their lease only inside the provider must remain native');
  } finally { configureMotion(null); }
});
