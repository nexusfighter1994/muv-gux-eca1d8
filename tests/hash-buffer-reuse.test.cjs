'use strict';
// Run with: node tests/hash-buffer-reuse.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const H = require(process.env.VF_HASH_REUSE_MODULE || path.join(__dirname, '..', 'node', 'hash-buffer-reuse.cjs'));

const BLOCK = H.BLOCK_BYTES;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-reuse-'));
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; }; }
function makeFile(name, size, seed) {
  const file = path.join(dir, name); const next = rng(seed); const data = Buffer.allocUnsafe(size);
  for (let i = 0; i + 4 <= size; i += 4) data.writeUInt32LE(next(), i);
  for (let i = size - (size % 4); i < size; i++) data[i] = next() & 255;
  fs.writeFileSync(file, data);
  return { file, digest: crypto.createHash('sha256').update(data).digest('hex') };
}
const never = () => { throw new Error('the original hasher must not be called'); };
const openFds = () => fs.readdirSync('/proc/self/fd').length;

test('same SHA-256 as a plain hash for sizes around the block size', async () => {
  const hasher = H.createReusingHasher(never);
  const sizes = [0, 1, 4095, BLOCK - 1, BLOCK, BLOCK + 1, 3 * BLOCK + 123, 9 * BLOCK];
  for (let i = 0; i < sizes.length; i++) {
    const made = makeFile('size-' + i, sizes[i], 100 + i);
    assert.strictEqual(await hasher(made.file), made.digest, 'size ' + sizes[i]);
  }
  assert.strictEqual(hasher.stats.files, sizes.length);
  assert.strictEqual(hasher.stats.errors, 0);
});

test('many hashes at once share the buffer without mixing their data (a turn is given up after every block)', async () => {
  const hasher = H.createReusingHasher(never, { sliceMs: 0, blockBytes: 65536 });
  const files = [];
  for (let i = 0; i < 40; i++) files.push(makeFile('many-' + i, 65536 * (1 + (i % 7)) + i * 977, 500 + i));
  const digests = await Promise.all(files.map(entry => hasher(entry.file)));
  for (let i = 0; i < files.length; i++) assert.strictEqual(digests[i], files[i].digest, 'file ' + i);
  assert.ok(hasher.stats.yields >= 100, 'turns given up: ' + hasher.stats.yields);
});

test('same result as the hasher it replaces, when that module is next to it', async t => {
  let other;
  try { other = require(process.env.VF_FINAL_HASH_MODULE || path.join(path.dirname(require.resolve(process.env.VF_HASH_REUSE_MODULE || path.join(__dirname, '..', 'node', 'hash-buffer-reuse.cjs'))), 'final-hash.cjs')); }
  catch (error) { t.skip('final-hash.cjs not found here'); return; }
  const cooperative = other.createFinalHasher(never);
  const hasher = H.createReusingHasher(cooperative);
  for (const size of [0, 777, BLOCK, 5 * BLOCK + 9]) {
    const made = makeFile('pair-' + size, size, 900 + size % 97);
    assert.strictEqual(await hasher(made.file), await cooperative(made.file));
    assert.strictEqual(await hasher(made.file), made.digest);
  }
  assert.strictEqual(hasher.finalHashVersion, cooperative.finalHashVersion);
});

test('a missing file is reported like before and no file handle stays open', async () => {
  const hasher = H.createReusingHasher(never);
  const made = makeFile('fd-check', 2 * BLOCK + 5, 77);
  const before = openFds();
  for (let i = 0; i < 100; i++) assert.strictEqual(await hasher(made.file), made.digest);
  for (let i = 0; i < 10; i++) await assert.rejects(() => hasher(path.join(dir, 'missing-' + i)), error => error.code === 'ENOENT');
  assert.strictEqual(openFds(), before, 'open file handles');
  assert.strictEqual(hasher.stats.errors, 10);
  assert.strictEqual(hasher.stats.active, 0);
});

test('a read error in the middle rejects, closes the file and leaves the next hash intact', async () => {
  let failAt = 2; let closed = 0;
  const flaky = { ...fs, readSync(...args) { if (--failAt === 0) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); return fs.readSync(...args); }, close(fd, cb) { closed += 1; return fs.close(fd, cb); } };
  const hasher = H.createReusingHasher(never, { fs: flaky });
  const made = makeFile('flaky', 3 * BLOCK, 5);
  await assert.rejects(() => hasher(made.file), error => error.code === 'EIO');
  assert.strictEqual(closed, 1);
  assert.strictEqual(await hasher(made.file), made.digest);
});

test('it creates no big buffers while hashing', async () => {
  const hasher = H.createReusingHasher(never);
  const made = makeFile('alloc', 6 * BLOCK, 3);
  const counts = { n: 0 };
  const originals = {};
  for (const name of ['allocUnsafe', 'allocUnsafeSlow', 'alloc', 'concat']) {
    originals[name] = Buffer[name];
    Buffer[name] = function (...args) { const out = originals[name].apply(this, args); if (out && out.byteLength >= 65536) counts.n += 1; return out; };
  }
  try { for (let i = 0; i < 20; i++) assert.strictEqual(await hasher(made.file), made.digest); }
  finally { for (const name of Object.keys(originals)) Buffer[name] = originals[name]; }
  assert.strictEqual(counts.n, 0, 'big buffers created: ' + counts.n);
});

test('switched off it hands everything to the hasher it wraps; wrapping twice changes nothing', async () => {
  let calls = 0; let on = false;
  const original = async file => { calls += 1; return 'from-original:' + path.basename(file); };
  const hasher = H.createReusingHasher(original, { enabled: () => on });
  const made = makeFile('switch', 1000, 9);
  assert.strictEqual(await hasher(made.file), 'from-original:switch');
  on = true;
  assert.strictEqual(await hasher(made.file), made.digest);
  assert.deepStrictEqual([calls, hasher.stats.delegated, hasher.stats.files], [1, 1, 1]);
  assert.strictEqual(H.createReusingHasher(hasher), hasher);
  assert.strictEqual(hasher.originalHasher, original);
  assert.throws(() => H.createReusingHasher(null), /original hasher must be a function/);
});

test('a big file gives the thread back in between, a small one does not', async () => {
  let clock = 0;
  const hasher = H.createReusingHasher(never, { now: () => (clock += 9), blockBytes: 65536 });
  const big = makeFile('slices', 65536 * 20, 21);
  assert.strictEqual(await hasher(big.file), big.digest);
  assert.ok(hasher.stats.yields >= 5 && hasher.stats.yields <= 20, 'turns given up: ' + hasher.stats.yields);
  const small = H.createReusingHasher(never);
  const tiny = makeFile('tiny', 5000, 22);
  assert.strictEqual(await small(tiny.file), tiny.digest);
  assert.strictEqual(small.stats.yields, 0);
});
