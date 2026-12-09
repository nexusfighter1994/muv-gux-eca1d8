'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const D = require(process.env.VF_SSE_MODULE || path.join(__dirname, '..', 'node', 'sse-data-detector.cjs'));

// The app's own function, copied character for character from the bundle of image 2026.11.27.14 (OJs).
function OJs(){let e="",t="field";return r=>{let n=!1;for(let o of String(r||"")){if(o===`
`||o==="\r"){e="",t="field";continue}if(t==="data"){/\s/u.test(o)||(n=!0);continue}t!=="other"&&(e+=o,"data:".startsWith(e)?e==="data:"&&(t="data"):t="other")}return n}}

// Small deterministic random generator, so a failure can be repeated.
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const PIECES = ['data:', 'data: ', 'data', 'dat', 'da', 'd', ':', 'event: ping', 'id: 7', ': keep-alive', 'retry: 100', '\n', '\n\n', '\r', '\r\n', ' ', '\t',
  '\u00a0', '\u2003', '\u2028', '\u3000', '\ufeff', '\u000b', '\u000c', '{"choices":[{"delta":{"content":"Hallo"}}]}', '[DONE]', 'x', 'D', 'datA:', 'data :',
  '\u{1F600}', '\u00e4', '\u5b87\u5b99', '"', '\\n', '0', 'data:data:', 'adata:'];
function randomStream(next, length) { let text = ''; for (let i = 0; i < length; i++) text += PIECES[Math.floor(next() * PIECES.length)]; return text; }
function cut(next, text) { const chunks = []; let at = 0; while (at < text.length) { const size = 1 + Math.floor(next() * 12); chunks.push(text.slice(at, at + size)); at += size; } return chunks; }

test('same answer as the app function for every chunk of 6,000 random streams, cut at random places', () => {
  let chunksCompared = 0; let withData = 0;
  for (let seed = 1; seed <= 6000; seed++) {
    const next = rng(seed); const text = randomStream(next, 5 + Math.floor(next() * 60));
    const native = OJs(); const fast = D.createDataDetector();
    for (const chunk of cut(next, text)) {
      const want = native(chunk); const got = fast(chunk);
      if (want !== got) assert.fail(`seed ${seed}: chunk ${JSON.stringify(chunk)} of ${JSON.stringify(text)} -> app ${want}, fast ${got}`);
      chunksCompared += 1; if (want) withData += 1;
    }
  }
  assert.ok(chunksCompared > 100000, 'chunks compared: ' + chunksCompared);
  assert.ok(withData > 5000 && withData < chunksCompared - 5000, 'both answers occur: ' + withData + ' of ' + chunksCompared);
});

test('surrogate pairs cut in the middle and every UTF-16 code unit after "data:" behave like the app function', () => {
  for (let code = 0; code <= 0xffff; code++) {
    const ch = String.fromCharCode(code); const native = OJs(); const fast = D.createDataDetector();
    assert.strictEqual(fast('data:'), native('data:'));
    assert.strictEqual(fast(ch), native(ch), 'code unit ' + code.toString(16) + ' as data');
    assert.strictEqual(fast('x'), native('x'), 'state after code unit ' + code.toString(16));
  }
  for (const text of ['data:\u{1F600}', 'data: \u{1F600}\n', '\u{1F600}data:x', 'da\u{1F600}ta:x\ndata:y']) {
    for (let at = 0; at <= text.length; at++) {
      const native = OJs(); const fast = D.createDataDetector();
      assert.deepStrictEqual([fast(text.slice(0, at)), fast(text.slice(at))], [native(text.slice(0, at)), native(text.slice(at))], JSON.stringify(text) + ' cut at ' + at);
    }
  }
});

test('plain cases read as expected', () => {
  const d = D.createDataDetector();
  assert.strictEqual(d(': keep-alive\n\n'), false);
  assert.strictEqual(d('event: ping\ndata: \n\n'), false, 'a data line with only blanks is no data');
  assert.strictEqual(d('da'), false);
  assert.strictEqual(d('ta: {"x":1}\n\n'), true, 'the field name may be split between chunks');
  assert.strictEqual(d('data:'), false);
  assert.strictEqual(d('  '), false);
  assert.strictEqual(d('x'), true, 'the data field goes on in the next chunk');
  assert.strictEqual(d('\r\nid: 5\r\n'), false);
  assert.strictEqual(d(null), false);
  assert.strictEqual(d(undefined), false);
  assert.strictEqual(d(12345), false, 'a number is read as its text, like the app does');
});

test('the wrapped factory hands out fast detectors, counts them and keeps the app factory for a failure', () => {
  let nativeMade = 0;
  const original = () => { nativeMade += 1; return OJs(); };
  const wrapped = D.wrapFactory(original);
  assert.strictEqual(wrapped.__vfSseDataDetector, true);
  assert.strictEqual(D.wrapFactory(wrapped), wrapped, 'not wrapped twice');
  const a = wrapped(); const b = wrapped();
  assert.notStrictEqual(a, b, 'every stream has its own state');
  assert.strictEqual(a('data: x'), true); assert.strictEqual(b('x'), false);
  assert.deepStrictEqual({ created: wrapped.stats.created, fallbacks: wrapped.stats.fallbacks, nativeMade }, { created: 2, fallbacks: 0, nativeMade: 0 });
  assert.throws(() => D.wrapFactory(null), /detector factory expected/);
});

test('it creates no garbage: the app function makes the collector run, this one does not', async () => {
  // Counted in garbage collections, not in milliseconds: on the loaded server a timing comparison is noise.
  const { PerformanceObserver } = require('node:perf_hooks');
  const next = rng(99); const chunks = [];
  for (let i = 0; i < 4000; i++) chunks.push('data: {"choices":[{"delta":{"content":"' + randomStream(next, 6).replace(/[\n\r"\\]/g, ' ') + '"}}]}\n\n');
  let collections = 0;
  const observer = new PerformanceObserver(list => { collections += list.getEntries().length; });
  observer.observe({ entryTypes: ['gc'] });
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  const measure = async make => {
    const detector = make(); await settle(); collections = 0; let hits = 0;
    for (let round = 0; round < 40; round++) for (const chunk of chunks) if (detector(chunk)) hits += 1;
    await settle(); return [collections, hits];
  };
  const [nativeGc, nativeHits] = await measure(OJs);
  const [fastGc, fastHits] = await measure(D.createDataDetector);
  observer.disconnect();
  assert.strictEqual(fastHits, nativeHits);
  assert.ok(nativeGc >= 20, 'the app function should make the collector run often, ran ' + nativeGc);
  assert.ok(fastGc * 10 <= nativeGc, `collections: fast ${fastGc}, app ${nativeGc}`);
});
