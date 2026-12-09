'use strict';
// Run with: node tests/temp-rm-async.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const M = require(process.env.VF_TEMP_RM_MODULE || path.join(__dirname, '..', 'node', 'temp-rm-async.cjs'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-rm-'));
const nativeRm = fs.rmSync;
test.after(() => { nativeRm(root, { recursive: true, force: true }); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const uuid = n => `0000${String(n).padStart(4, '0')}-1111-2222-3333-444455556666`;
const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const patterns = [new RegExp('^' + escaped + '/analyze-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')];
function makeDir(name, files = 5) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  for (let i = 0; i < files; i++) fs.writeFileSync(path.join(dir, i % 2 ? 'sub' : '.', 'f' + i), 'x'.repeat(2000));
  return dir;
}
async function untilIdle(api) { for (let i = 0; i < 400 && !api.idle(); i++) await sleep(10); assert.ok(api.idle(), 'background deletes finished'); }
async function withInstall(options, fn) { const api = M.install({ patterns, syncExports: false, ...options }); try { return await fn(api); } finally { api.uninstall(); } }

test('an analysis folder is gone from its path at once and deleted in the background', () => withInstall({}, async api => {
  const dir = makeDir('analyze-' + uuid(1), 12);
  assert.strictEqual(fs.rmSync(dir, { recursive: true, force: true }), undefined);
  assert.strictEqual(fs.existsSync(dir), false, 'the path is free right after the call');
  assert.deepStrictEqual([api.stats.moved, api.stats.passed, api.stats.fallbacks], [1, 0, 0]);
  await untilIdle(api);
  assert.deepStrictEqual(fs.readdirSync(root).filter(name => name.includes(uuid(1))), [], 'nothing of it is left');
  assert.deepStrictEqual([api.stats.deleted, api.stats.deleteErrors], [1, 0]);
}));

test('everything else is deleted by Node as before', () => withInstall({}, async api => {
  const other = makeDir('other-' + uuid(2));
  const file = path.join(root, 'analyze-' + uuid(3));           // a matching name that is asked for without "recursive"
  fs.writeFileSync(file, 'x');
  fs.rmSync(other, { recursive: true, force: true });
  fs.rmSync(file, { force: true });
  assert.deepStrictEqual([fs.existsSync(other), fs.existsSync(file)], [false, false]);
  assert.deepStrictEqual([api.stats.moved, api.stats.passed], [0, 2]);
  const nested = makeDir('analyze-' + uuid(4));
  fs.rmSync(path.join(nested, 'sub'), { recursive: true, force: true });   // a path inside is not the folder itself
  assert.strictEqual(api.stats.passed, 3);
  nativeRm(nested, { recursive: true, force: true });
}));

test('a folder that is not there: silent with force, the usual error without', () => withInstall({}, async api => {
  const missing = path.join(root, 'analyze-' + uuid(5));
  assert.strictEqual(fs.rmSync(missing, { recursive: true, force: true }), undefined);
  assert.throws(() => fs.rmSync(missing, { recursive: true }), error => error.code === 'ENOENT');
  assert.deepStrictEqual([api.stats.missing, api.stats.fallbacks, api.stats.moved], [1, 1, 0]);
}));

test('many folders: all deleted, never more than two at a time', async () => {
  let running = 0; let peak = 0;
  const counting = { ...fs, promises: { ...fs.promises, rm: async (...args) => { running += 1; peak = Math.max(peak, running); try { await sleep(15); return await fs.promises.rm(...args); } finally { running -= 1; } } } };
  // The wrapper is put on this object, the test calls it there.
  const api = M.install({ fs: counting, patterns, syncExports: false });
  try {
    const dirs = []; for (let i = 0; i < 25; i++) dirs.push(makeDir('analyze-' + uuid(100 + i), 3));
    for (const dir of dirs) counting.rmSync(dir, { recursive: true, force: true });
    assert.ok(dirs.every(dir => !fs.existsSync(dir)));
    await untilIdle(api);
    assert.strictEqual(api.stats.deleted, 25);
    assert.ok(peak <= 2, 'deletes at once: ' + peak);
    assert.deepStrictEqual(fs.readdirSync(root).filter(name => name.includes('.vf-rm-')), []);
  } finally { api.uninstall(); }
});

test('when the rename fails for another reason, Node deletes as before', async () => {
  const failing = { ...fs, renameSync() { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); } };
  const api = M.install({ fs: failing, patterns, syncExports: false });
  try {
    const dir = makeDir('analyze-' + uuid(6));
    failing.rmSync(dir, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(dir), false);
    assert.deepStrictEqual([api.stats.fallbacks, api.stats.moved], [1, 0]);
  } finally { api.uninstall(); }
});

test('switched off or uninstalled it changes nothing; a second install returns the first', async () => {
  const before = fs.rmSync;
  const api = M.install({ patterns, syncExports: false });
  assert.strictEqual(M.install({ patterns, syncExports: false }), api);
  api.state.enabled = false;
  const dir = makeDir('analyze-' + uuid(7));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepStrictEqual([fs.existsSync(dir), api.stats.moved, api.stats.passed], [false, 0, 1]);
  api.uninstall();
  assert.strictEqual(fs.rmSync, before);
});

test('the built-in pattern fits the real folder names and nothing near them', () => {
  const p = M.PATTERNS[0];
  assert.ok(p.test('/data/tmp/vidforge-video-search/analyze-0018aa6f-9b04-47d3-84c6-5261ec70d7bf'));
  for (const no of ['/data/tmp/vidforge-video-search', '/data/tmp/vidforge-video-search/', '/data/tmp/vidforge-video-search/analyze-0018aa6f-9b04-47d3-84c6-5261ec70d7bf/clip.mp4',
    '/data/tmp/vidforge-video-search/analyze-0018aa6f-9b04-47d3-84c6-5261ec70d7bf.vf-rm-1-2', '/data/projects/analyze-0018aa6f-9b04-47d3-84c6-5261ec70d7bf', '/data/tmp/vidforge-contact-sheets/36e5af79-d14e-437b-9fce-2121134e19c9',
    '/data/tmp/vidforge-video-search/../analyze-0018aa6f-9b04-47d3-84c6-5261ec70d7bf']) assert.ok(!p.test(no), no);
});
