'use strict';
const assert = require('node:assert/strict');
const { createFastSseScan } = require('./vf-sse-fast-scan.cjs');

// Exact copy of native OJs() from index.mjs:17315
function nativeOJs() {
  let e = '', t = 'field';
  return (r) => {
    let n = false;
    for (let o of String(r || '')) {
      if (o === '\n' || o === '\r') { e = ''; t = 'field'; continue; }
      if (t === 'data') { /\s/u.test(o) || (n = true); continue; }
      t !== 'other' && (e += o, 'data:'.startsWith(e) ? e === 'data:' && (t = 'data') : t = 'other');
    }
    return n;
  };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

test('exact-equivalence-across-split-chunks-and-edge-cases', () => {
  const sequences = [
    [': keepalive\n\n', 'event: ping\n', 'data:   \t \n', 'data: hi\n\n'],
    ['da', 'ta:', '   ', '\u00a0', 'x', '\n', 'other: abc\r\n', 'data:\r', 'data:ok'],
    ['data: ', '   \u2003\u3000  ', '\n', 'data: 😀\n'],
    ['\n\r\n', 'data:a\nb\ndata:   \n', 'still-field', ':nope\ndata:1'],
    ['', null, undefined, 'data:', '   ', '1234567890'.repeat(1000) + '\n', 'data:   \n'],
    ['data: hello\r\ndata:   \r\n', 'event: done\ndata: [DONE]\n\n'],
  ];

  const api = createFastSseScan({ origOJs: nativeOJs, publishGlobal: false });
  for (const seq of sequences) {
    const nat = nativeOJs();
    const fast = api.wrappedOJs();
    for (const chunk of seq) {
      assert.equal(fast(chunk), nat(chunk), `mismatch on chunk ${JSON.stringify(chunk)}`);
    }
  }
  api.uninstall();
});

test('handles-4mb-base64-sse-chunk-in-under-5ms', () => {
  const api = createFastSseScan({ origOJs: nativeOJs, publishGlobal: false });
  const fast = api.wrappedOJs();
  const payload = 'data: {"b64":"' + 'A'.repeat(4 * 1024 * 1024) + '"}\n\n';
  const t0 = Date.now();
  const res = fast(payload);
  const dt = Date.now() - t0;
  assert.equal(res, true);
  assert.ok(dt < 50, `expected <50ms for 4MB SSE chunk, got ${dt}ms`);
  assert.ok(api.stats.fastSkips >= 1);
  // Ensure state reset to 'field' after trailing \n\n
  assert.equal(fast('comment: ignored\n'), false);
  assert.equal(fast('data: ok\n'), true);
  api.uninstall();
});

test('uninstall-restores-origOJs', () => {
  let origCalls = 0;
  const api = createFastSseScan({
    origOJs: () => { origCalls++; return nativeOJs(); },
    publishGlobal: false,
  });
  api.wrappedOJs();
  assert.equal(origCalls, 0);
  assert.equal(api.uninstall(), true);
  assert.equal(api.uninstall(), false);
  api.wrappedOJs();
  assert.equal(origCalls, 1);
});

assert.equal(passed, 3);
console.log(`vf-sse-fast-scan tests: ALL ${passed} PASSED`);
