// alpha-result-stream-v1: readResult must give the same result object (data emptied) and the same bytes as the old
// path JSON.parse(text) + decodeBase64(result.data), and fail wherever the old path failed. Run: node --expose-gc <file>
import assert from 'node:assert';
import crypto from 'node:crypto';
import { readResult } from './alpha-hook.mjs';
import { decodeBase64, MAX_OUTPUT, MAX_RESPONSE, hash } from './alpha-worker.mjs';

const pyDump = v => v && typeof v === 'object' && !Array.isArray(v)
  ? '{' + Object.entries(v).map(([k, x]) => JSON.stringify(k) + ': ' + pyDump(x)).join(', ') + '}'
  : Array.isArray(v) ? '[' + v.map(pyDump).join(', ') + ']' : JSON.stringify(v);
const resultFor = (bytes, extra = {}) => ({ version: 1, id: crypto.randomBytes(16).toString('hex'), contract: 'c1',
  kind: 'frameshift-alpha-v1', format: 'mov', backend: 'software/cpu', payloadSha256: 'a'.repeat(64), sha256: hash(bytes),
  data: bytes.toString('base64'), probe: { width: 1920, height: 1080, duration: 5, frames: 120, codec: 'prores' }, ...extra });

function responseOf(text, { length = 'exact', chunkMax = 70000 } = {}) {
  const body = Buffer.from(text, 'utf8');
  const cl = length === 'exact' ? String(body.length) : length === 'none' ? null : String(length);
  let at = 0;
  const stream = new ReadableStream({ pull(c) {
    if (at >= body.length) { c.close(); return; }
    const n = 1 + Math.floor(Math.random() * chunkMax);
    c.enqueue(new Uint8Array(body.subarray(at, at + n))); at += n;
  } });
  return { ok: true, status: 200, body: stream, headers: { get: k => (k.toLowerCase() === 'content-length' ? cl : null) } };
}

async function same(text, label, opts = {}, outMax = MAX_OUTPUT) {
  let ref, refErr;
  try { ref = JSON.parse(text); ref = { result: ref, bytes: decodeBase64(ref?.data, outMax) }; } catch (e) { refErr = e; }
  let got, gotErr;
  try { got = await readResult(responseOf(text, opts), MAX_RESPONSE, outMax); } catch (e) { gotErr = e; }
  if (refErr) { assert.ok(gotErr, `${label}: old path failed (${refErr.message}), new path must fail too`); return 'both-fail'; }
  assert.ok(!gotErr, `${label}: new path failed: ${gotErr?.message}`);
  assert.ok(got.bytes.equals(ref.bytes), `${label}: bytes differ`);
  assert.deepStrictEqual(got.result, got.fast ? { ...ref.result, data: '' } : ref.result, `${label}: result differs`);
  return got.fast ? 'fast' : 'fallback';
}

const tally = {};
const count = k => { tally[k] = (tally[k] || 0) + 1; };
// 1. sizes around the padding and piece boundaries, both JSON styles, with and without / with wrong content-length
const sizes = [0, 1, 2, 3, 4, 5, 73727, 73728, 73729, 147456, 147457, 1 << 20, 5 * 1024 * 1024 + 7];
for (const n of sizes) for (const style of ['py', 'js']) for (const length of ['exact', 'none', 'short']) {
  const bytes = crypto.randomBytes(n);
  const obj = resultFor(bytes);
  const text = style === 'py' ? pyDump(obj) : JSON.stringify(obj);
  const mode = length === 'short' ? Math.max(1, Math.floor(Buffer.byteLength(text) / 2)) : length;
  const r = await same(text, `n=${n} ${style} ${length}`, { length: mode });
  count(r);
  if (n > 0) assert.strictEqual(r, 'fast', `n=${n} ${style} ${length} should take the fast path`);
}
// 2. strictness: every malformed data string fails in both paths
const good = crypto.randomBytes(98304 * 3 / 4 * 2).toString('base64'); // exactly two pieces
const bad = {
  nonCanonicalTail: 'QR==',
  padInMiddleAtPieceEnd: good.slice(0, 98300) + 'QQ==' + good.slice(98304),
  padInMiddle: 'QQ==QUFB',
  badChar: 'QUF*',
  urlSafe: 'QU-_',
  notMultipleOf4: 'QUFBQ',
  newlineInside: 'QUFB\nQUFB',
  nonAscii: 'QUFBÄUFB',
};
for (const [label, data] of Object.entries(bad)) {
  const text = pyDump({ ...resultFor(Buffer.from('x')), data });
  assert.strictEqual(await same(text, label), 'both-fail', `${label} must fail`); count('both-fail');
}
// 3. shapes that must take the old full parse and still give the same answer
const b = crypto.randomBytes(300000);
const shapes = {
  escapedSlash: JSON.stringify(resultFor(b)).replace(/\//g, '\\/'),
  duplicateDataLastWins: JSON.stringify(resultFor(b)).replace(/}$/, ',"data":' + JSON.stringify(crypto.randomBytes(30).toString('base64')) + '}'),
  nestedDataFirst: JSON.stringify({ meta: { data: 'QUFB' }, ...resultFor(b) }),
  dataNotString: JSON.stringify({ ...resultFor(b), data: 5 }),
  noData: JSON.stringify((({ data, ...rest }) => rest)(resultFor(b))),
  arrayTop: JSON.stringify([resultFor(b)]),
  brokenJsonOutside: pyDump(resultFor(b)).replace('"version": 1', '"version": 1,,'),
};
for (const [label, text] of Object.entries(shapes)) { const r = await same(text, label); count(r); assert.notStrictEqual(r, 'fast', label); }
// 4. limits: response size and output size
const big = pyDump(resultFor(crypto.randomBytes(2 * 1024 * 1024)));
await assert.rejects(readResult(responseOf(big, { length: 'none' }), 1024 * 1024, MAX_OUTPUT), /response size/);
await assert.rejects(readResult(responseOf(big, { length: 'exact' }), 1024 * 1024, MAX_OUTPUT), /response size/);
assert.strictEqual(await same(big, 'output over limit', {}, 1024 * 1024), 'both-fail'); count('both-fail');
await assert.rejects(readResult({ ok: false, body: null, headers: { get: () => null } }, MAX_RESPONSE, MAX_OUTPUT), /Home unavailable/);
// 5. abort while reading
{
  const ac = new AbortController();
  const stream = new ReadableStream({ pull(c) { return new Promise(r => setTimeout(() => { try { c.enqueue(new Uint8Array(10)); } catch {} r(); }, 20)); } });
  setTimeout(() => ac.abort(Error('stop')), 60);
  await assert.rejects(readResult({ ok: true, body: stream, headers: { get: () => null } }, MAX_RESPONSE, MAX_OUTPUT, ac.signal), /stop/);
}
// 6. memory: a 96 MB MOV (128 MB of base64), old path vs new path, heap growth while the result is held
if (globalThis.gc) {
  const mov = crypto.randomBytes(96 * 1024 * 1024);
  const text = pyDump(resultFor(mov));
  const measure = async fn => { gc(); const h0 = process.memoryUsage(); const held = await fn(); const h1 = process.memoryUsage();
    const out = { heapMB: Math.round((h1.heapUsed - h0.heapUsed) / 1048576), externalMB: Math.round((h1.external - h0.external) / 1048576) };
    assert.ok(held.bytes.equals(mov)); return out; };
  const oldPath = await measure(async () => { const t = Buffer.from(text).toString('utf8'); const r = JSON.parse(t); return { r, bytes: decodeBase64(r.data, MAX_OUTPUT) }; });
  const newPath = await measure(() => readResult(responseOf(text), MAX_RESPONSE, MAX_OUTPUT));
  console.log('memory held right after reading a 96 MB MOV: old', JSON.stringify(oldPath), 'new', JSON.stringify(newPath));
  assert.ok(newPath.heapMB < 16, 'no big string stays in the V8 heap');
}
console.log('alpha-result-read test ok', JSON.stringify(tally));
