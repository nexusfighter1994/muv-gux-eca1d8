'use strict';
const assert = require('node:assert/strict');
const { install, createCoalescingStream, isSseResponse } = require('./vf-sse-coalesce.cjs');

async function readAll(stream) {
  const reader = stream.getReader();
  const parts = [];
  let reads = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    reads++;
    parts.push(Buffer.from(value));
  }
  return { buf: Buffer.concat(parts), reads };
}

async function main() {
  let passed = 0;
  const run = async (name, fn) => {
    await fn();
    passed++;
    console.log('PASS:', name);
  };

  // 1. Coalesces 200 tiny 1-byte + line chunks byte-for-byte with massive chunk reduction
  await run('coalesces-micro-chunks-byte-identical', async () => {
    const expectedParts = [];
    let i = 0;
    const src = new ReadableStream({
      pull(c) {
        if (i >= 200) { c.close(); return; }
        const chunk = i % 2 === 0
          ? Buffer.from(`data: {"i":${i},"txt":"hello-world-token"}\n`)
          : Buffer.from('\n');
        expectedParts.push(chunk);
        c.enqueue(chunk);
        i++;
      },
    });
    const stats = { streamsWrapped: 0, activeStreams: 0, streamsClosed: 0, streamsCanceled: 0, streamErrors: 0, inChunks: 0, outChunks: 0, inBytes: 0, outBytes: 0 };
    const wrapped = createCoalescingStream(src, { flushMs: 40, maxBytes: 4096, stats });
    const { buf, reads } = await readAll(wrapped);
    const expected = Buffer.concat(expectedParts);
    assert.deepEqual(buf, expected);
    assert.equal(stats.inChunks, 200);
    assert.ok(reads <= 4, `expected <=4 coalesced reads, got ${reads}`);
    assert.equal(stats.inBytes, expected.length);
    assert.equal(stats.outBytes, expected.length);
    assert.equal(stats.activeStreams, 0);
    assert.equal(stats.streamsClosed, 1);
  });

  // 2. Preserves multi-byte UTF-8 sequences split across raw chunks
  await run('preserves-split-utf8-bytes', async () => {
    const text = 'Äpfel 🚀 Öl über Straßen — 测试 123\n';
    const raw = Buffer.from(text, 'utf8');
    let idx = 0;
    const src = new ReadableStream({
      pull(c) {
        if (idx >= raw.length) { c.close(); return; }
        c.enqueue(raw.subarray(idx, idx + 1)); // 1 byte per chunk!
        idx++;
      },
    });
    const wrapped = createCoalescingStream(src, { flushMs: 30, maxBytes: 1024 });
    const { buf, reads } = await readAll(wrapped);
    assert.equal(buf.toString('utf8'), text);
    assert.equal(reads, 1);
  });

  // 3. Flushes partial buffer on flushMs timer during slow trickle (never hangs waiting for maxBytes)
  await run('flushes-on-timer-during-trickle', async () => {
    let sent = 0;
    let timerId = null;
    const src = new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('data: first\n\n'));
        sent = 1;
        timerId = setTimeout(() => {
          c.enqueue(Buffer.from('data: second\n\n'));
          c.close();
        }, 120);
      },
      cancel() { if (timerId) clearTimeout(timerId); },
    });
    const wrapped = createCoalescingStream(src, { flushMs: 25, maxBytes: 16384 });
    const reader = wrapped.getReader();
    const t0 = Date.now();
    const r1 = await reader.read();
    const dt1 = Date.now() - t0;
    assert.equal(r1.done, false);
    assert.equal(Buffer.from(r1.value).toString('utf8'), 'data: first\n\n');
    assert.ok(dt1 < 100, `expected first chunk flushed via timer <100ms, got ${dt1}ms`);
    const r2 = await reader.read();
    assert.equal(r2.done, false);
    assert.equal(Buffer.from(r2.value).toString('utf8'), 'data: second\n\n');
    const r3 = await reader.read();
    assert.equal(r3.done, true);
  });

  // 4. Immediate flush on EOF without waiting for flushMs (even if flushMs is huge)
  await run('immediate-flush-on-eof', async () => {
    const src = new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('tiny'));
        c.close();
      },
    });
    const t0 = Date.now();
    const wrapped = createCoalescingStream(src, { flushMs: 5000, maxBytes: 16384 });
    const { buf } = await readAll(wrapped);
    const dt = Date.now() - t0;
    assert.equal(buf.toString('utf8'), 'tiny');
    assert.ok(dt < 200, `expected immediate EOF flush, got ${dt}ms`);
  });

  // 5. Propagates upstream errors cleanly and resets activeStreams
  await run('propagates-upstream-error', async () => {
    let n = 0;
    const src = new ReadableStream({
      pull(c) {
        if (n++ === 0) c.enqueue(Buffer.from('ok'));
        else c.error(new Error('upstream-boom'));
      },
    });
    const stats = { streamsWrapped: 0, activeStreams: 0, streamsClosed: 0, streamsCanceled: 0, streamErrors: 0, inChunks: 0, outChunks: 0, inBytes: 0, outBytes: 0 };
    const wrapped = createCoalescingStream(src, { flushMs: 50, maxBytes: 16384, stats });
    await assert.rejects(() => readAll(wrapped), /upstream-boom/);
    assert.equal(stats.activeStreams, 0);
    assert.equal(stats.streamErrors, 1);
  });

  // 6. Propagates downstream cancel to upstream source immediately
  await run('propagates-downstream-cancel', async () => {
    let upstreamCanceled = false;
    const src = new ReadableStream({
      start(c) { c.enqueue(Buffer.from('chunk1')); },
      cancel() { upstreamCanceled = true; },
    });
    const stats = { streamsWrapped: 0, activeStreams: 0, streamsClosed: 0, streamsCanceled: 0, streamErrors: 0, inChunks: 0, outChunks: 0, inBytes: 0, outBytes: 0 };
    const wrapped = createCoalescingStream(src, { flushMs: 20, maxBytes: 16384, stats });
    const reader = wrapped.getReader();
    const r1 = await reader.read();
    assert.equal(Buffer.from(r1.value).toString(), 'chunk1');
    await reader.cancel('caller-abort');
    assert.equal(upstreamCanceled, true);
    assert.equal(stats.activeStreams, 0);
    assert.equal(stats.streamsCanceled, 1);
  });

  // 7. Backpressure bounds upstream pulls when downstream pauses
  await run('backpressure-bounds-reads', async () => {
    let pulled = 0;
    const src = new ReadableStream({
      pull(c) {
        pulled++;
        if (pulled > 50) { c.close(); return; }
        c.enqueue(Buffer.alloc(1024, 65));
      },
    });
    const wrapped = createCoalescingStream(src, { flushMs: 50, maxBytes: 4096 });
    const reader = wrapped.getReader();
    const first = await reader.read();
    assert.equal(first.value.byteLength, 4096);
    await new Promise(r => setTimeout(r, 30));
    assert.ok(pulled <= 16, `expected backpressure to pause upstream pulls (got ${pulled})`);
    // Drain rest
    let total = first.value.byteLength;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    assert.equal(total, 50 * 1024);
  });

  // 8. Fetch wrapper: wraps SSE, passes through JSON/images/errors untouched, and uninstall() cleanly restores
  await run('fetch-wrapper-and-uninstall', async () => {
    const fakeTarget = {};
    const origFetch = async (url, init) => {
      if (url.includes('/sse')) {
        let i = 0;
        const body = new ReadableStream({
          pull(c) {
            if (i >= 50) { c.close(); return; }
            c.enqueue(Buffer.from(i % 2 === 0 ? `data: ${i}\n` : '\n'));
            i++;
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.includes('/err')) {
        return new Response('bad', { status: 503, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    fakeTarget.fetch = origFetch;
    const handle = install({ target: fakeTarget, flushMs: 30, maxBytes: 4096 });
    assert.equal(handle.active, true);

    // Non-SSE passthrough
    const rJson = await fakeTarget.fetch('https://example.test/api', { method: 'GET' });
    assert.equal(await rJson.text(), '{"ok":true}');
    assert.equal(handle.stats.passThrough, 1);

    // Error SSE passthrough (!res.ok)
    const rErr = await fakeTarget.fetch('https://example.test/err', { headers: { accept: 'text/event-stream' } });
    assert.equal(rErr.status, 503);
    assert.equal(await rErr.text(), 'bad');
    assert.equal(handle.stats.passThrough, 2);

    // SSE response wrapped & coalesced
    const rSse = await fakeTarget.fetch('https://example.test/sse', { headers: { accept: 'text/event-stream' } });
    assert.equal(rSse.ok, true);
    assert.equal(rSse.status, 200);
    assert.equal(rSse instanceof Response, true);
    assert.equal(rSse.headers.get('content-type'), 'text/event-stream');
    const { buf, reads } = await readAll(rSse.body);
    assert.ok(buf.toString('utf8').includes('data: 48\n\n'));
    assert.equal(reads, 1);
    assert.equal(handle.stats.responsesWrapped, 1);
    assert.equal(handle.stats.inChunks, 50);
    assert.equal(handle.stats.outChunks, 1);

    // Clean rollback via uninstall()
    assert.equal(handle.uninstall(), true);
    assert.equal(handle.active, false);
    assert.equal(fakeTarget.fetch, origFetch);
    assert.equal(handle.uninstall(), false);
  });

  // 9. isSseResponse rejects image/video even if accept mentions text/event-stream
  await run('rejects-binary-content-types', async () => {
    const imgRes = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    assert.equal(isSseResponse('http://127.0.0.1:8091/v1/download/x.jpg', { headers: { Accept: 'text/event-stream' } }, imgRes), false);
    const sseByHeader = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'text/plain' } });
    assert.equal(isSseResponse('https://api.example/v1/chat', { headers: { Accept: 'text/event-stream' } }, sseByHeader), true);
  });

  console.log(`ALL ${passed} TESTS PASSED`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
