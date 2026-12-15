'use strict';
// Run with: node tests/buffer-release.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buf-release-'));
process.env.VF_BUFFER_RELEASE_KNOB = path.join(dir, 'knob.json');
const R = require(process.env.VF_BUFFER_RELEASE_MODULE || path.join(__dirname, '..', 'node', 'buffer-release.cjs'));
const MB = 1048576;
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a big dedicated buffer is given back at once', () => {
  const before = R.stats.released;
  const b = Buffer.allocUnsafe(4 * MB); b.fill(1);
  const ab = b.buffer;
  assert.strictEqual(R.release(b, 't1'), true);
  assert.strictEqual(ab.detached, true);
  assert.strictEqual(b.length, 0);
  assert.strictEqual(R.stats.released, before + 1);
  assert.strictEqual(R.stats.sites.t1.bytes, 4 * MB);
});

test('a view that starts at 0 of a larger buffer releases the whole buffer (readWholeFileFast shape)', () => {
  const b = Buffer.allocUnsafe(MB + 1); const view = b.subarray(0, MB);
  assert.strictEqual(R.release(view, 't2'), true);
  assert.strictEqual(b.buffer.detached, true);
});

test('small buffers and the shared pool are never touched', () => {
  const small = Buffer.allocUnsafe(100); small.fill(7);           // from Node's 8 KiB pool
  const neighbour = Buffer.allocUnsafe(100); neighbour.fill(9);
  assert.strictEqual(R.release(small, 't3'), false);
  assert.strictEqual(small[0], 7); assert.strictEqual(neighbour[99], 9);
  const mid = Buffer.allocUnsafe(200 * 1024); mid.fill(3);          // dedicated but below the 256 KiB floor
  assert.strictEqual(R.release(mid, 't3'), false);
  assert.strictEqual(mid[mid.length - 1], 3);
  assert.strictEqual(R.stats.sites.t3, undefined);
});

test('other inputs: twice, shared memory, junk; never throws', () => {
  const b = Buffer.allocUnsafe(MB);
  assert.strictEqual(R.release(b), true);
  assert.strictEqual(R.release(b), false);
  const shared = Buffer.from(new SharedArrayBuffer(MB));
  assert.strictEqual(R.release(shared), false); shared[0] = 1;
  for (const junk of [null, undefined, 0, 'text', {}, [], new Uint8Array(0)]) assert.strictEqual(R.release(junk), false);
  assert.strictEqual(R.release(new ArrayBuffer(MB)), true);
  assert.strictEqual(R.stats.errors, 0);
});

test('a Blob made from the buffer keeps its bytes', async () => {
  const b = crypto.randomBytes(3 * MB); const sum = crypto.createHash('sha256').update(b).digest('hex');
  const blob = new Blob([b], { type: 'video/mp4' });
  assert.strictEqual(R.release(b), true);
  const back = Buffer.from(await blob.arrayBuffer());
  assert.strictEqual(crypto.createHash('sha256').update(back).digest('hex'), sum);
  assert.strictEqual(blob.type, 'video/mp4');
});

test('openAsBlob fast path: same bytes as the file, read buffer released', async () => {
  const F = require(path.join(__dirname, '..', 'node', 'vf-openasblob-fast.cjs'));
  const fakeFs = { openAsBlob: fs.openAsBlob, promises: fs.promises };
  const api = F.install({ fsModule: fakeFs, publishGlobal: false });
  const before = (R.stats.sites.openAsBlob || { released: 0 }).released;
  for (const size of [1, 1000, 300 * 1024, 2 * MB + 17]) {
    const file = path.join(dir, 'f' + size + '.bin'); const data = crypto.randomBytes(size); fs.writeFileSync(file, data);
    const blob = await fakeFs.openAsBlob(file, { type: 'audio/mpeg' });
    assert.strictEqual(blob.size, size); assert.strictEqual(blob.type, 'audio/mpeg');
    assert.ok(Buffer.from(await blob.arrayBuffer()).equals(data), 'bytes differ at size ' + size);
  }
  assert.strictEqual(api.stats.fastBlobs, 4);
  assert.strictEqual(R.stats.sites.openAsBlob.released, before + 2);   // 300 KiB and 2 MiB; the two small ones stay with the collector
  api.uninstall();
});

test('knob file switches it off and on again', async () => {
  fs.writeFileSync(process.env.VF_BUFFER_RELEASE_KNOB, '{"enabled": false}');
  R.state.knobAt = 0; R.release(Buffer.allocUnsafe(MB)); await wait(150);
  const b = Buffer.allocUnsafe(MB); b[0] = 5;
  assert.strictEqual(R.release(b), false); assert.strictEqual(b[0], 5);
  fs.unlinkSync(process.env.VF_BUFFER_RELEASE_KNOB);
  R.state.knobAt = 0; R.release(Buffer.allocUnsafe(100)); await wait(150);
  assert.strictEqual(R.release(b), true);
});
