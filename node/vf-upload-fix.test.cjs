'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const uploadFix = require('./vf-upload-fix.cjs');
const sseCoalesce = require('./vf-sse-coalesce.cjs');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-upload-fix-test-'));
  const file5m = path.join(tmpDir, 'voiceover.wav');
  const data5m = crypto.randomBytes(5 * 1024 * 1024 + 12345);
  fs.writeFileSync(file5m, data5m);
  const hash5m = sha256(data5m);

  const file2m = path.join(tmpDir, 'prepatch_voiceover.wav');
  const data2m = crypto.randomBytes(2 * 1024 * 1024 + 777);
  fs.writeFileSync(file2m, data2m);
  const hash2m = sha256(data2m);

  // Create a pre-patch openAsBlob BEFORE installing vf-upload-fix (tests /proc/self/fd recovery on Linux).
  const prePatchBlob = await fs.openAsBlob(file2m);
  const prePatchFd = new FormData();
  prePatchFd.append('file', prePatchBlob, 'prepatch_voiceover.wav');

  // Local mock fflow server supporting both octet-stream and multipart inspection.
  const received = [];
  let slowMode = false;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: hello\n\n');
      res.end();
      return;
    }
    if (u.pathname === '/v1/upload') {
      const h = crypto.createHash('sha256');
      let bytes = 0;
      req.on('data', (c) => {
        bytes += c.length;
        h.update(c);
        if (slowMode) {
          req.pause();
          setTimeout(() => {
            if (!req.destroyed) req.resume();
          }, 80);
        }
      });
      req.on('end', () => {
        const rec = {
          url: req.url,
          filename: u.searchParams.get('filename'),
          contentType: req.headers['content-type'],
          contentLength: req.headers['content-length'],
          authorization: req.headers['authorization'],
          bytes,
          sha256: h.digest('hex'),
        };
        received.push(rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              path: 'inputs/' + (rec.filename || 'upload.bin'),
              download_url: `http://127.0.0.1:${port}/v1/download/inputs/${rec.filename || 'upload.bin'}`,
              size: bytes,
            },
          })
        );
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok:' + u.pathname);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // Save original references to verify clean uninstall.
  const baseFetch = globalThis.fetch;
  const baseOpenAsBlob = fs.openAsBlob;
  const baseAppend = FormData.prototype.append;
  const baseSet = FormData.prototype.set;
  const baseDelete = FormData.prototype.delete;

  // Layer H10 SSE coalescer first, then vf-upload-fix on top.
  const sseHandle = sseCoalesce.install({ target: globalThis });
  const fetchAfterSse = globalThis.fetch;
  const fixHandle = uploadFix.install({
    target: globalThis,
    allowedPorts: [port],
    chunkBytes: 1024 * 1024, // 1 MiB chunks in test to exercise multi-chunk loop
  });

  try {
    // 1. Non-upload GET passes straight through (and preserves SSE coalescer).
    const rSse = await fetch(`http://127.0.0.1:${port}/sse`);
    assert.equal(rSse.status, 200);
    const sseReader = rSse.body.getReader();
    const sseParts = [];
    while (true) {
      const { done, value } = await sseReader.read();
      if (done) break;
      sseParts.push(Buffer.from(value));
    }
    assert.equal(Buffer.concat(sseParts).toString('utf8'), 'data: hello\n\n');
    assert.equal(sseHandle.stats.responsesWrapped, 1);

    // 2. Tracked openAsBlob in FormData -> raw application/octet-stream + exact SHA-256.
    const fd1 = new FormData();
    fd1.append('file', await fs.openAsBlob(file5m), 'voiceover.wav');
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/upload`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-123' },
      body: fd1,
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.success, true);
    assert.equal(j1.data.size, data5m.length);
    const rec1 = received[received.length - 1];
    assert.equal(rec1.contentType, 'application/octet-stream');
    assert.equal(rec1.contentLength, String(data5m.length));
    assert.equal(rec1.filename, 'voiceover.wav');
    assert.equal(rec1.authorization, 'Bearer test-token-123');
    assert.equal(rec1.sha256, hash5m);
    assert.equal(fixHandle.stats.fastPathFile, 1);

    // 3. Small in-memory Blob in FormData -> raw application/octet-stream + exact SHA-256.
    const smallBuf = crypto.randomBytes(65432);
    const fd2 = new FormData();
    fd2.append('file', new Blob([smallBuf]), 'small.wav');
    const r2 = await fetch(`http://127.0.0.1:${port}/v1/upload`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-456' },
      body: fd2,
    });
    assert.equal(r2.status, 200);
    const rec2 = received[received.length - 1];
    assert.equal(rec2.contentType, 'application/octet-stream');
    assert.equal(rec2.filename, 'small.wav');
    assert.equal(rec2.sha256, sha256(smallBuf));
    assert.equal(fixHandle.stats.fastPathMemory, 1);

    // 4. Pre-patch openAsBlob -> on Linux recovers via /proc/self/fd; on Windows uses memory path (2MB <= 32MB).
    const r3 = await fetch(`http://127.0.0.1:${port}/v1/upload`, {
      method: 'POST',
      headers: { authorization: 'Bearer pre-patch' },
      body: prePatchFd,
    });
    assert.equal(r3.status, 200);
    const rec3 = received[received.length - 1];
    assert.equal(rec3.contentType, 'application/octet-stream');
    assert.equal(rec3.filename, 'prepatch_voiceover.wav');
    assert.equal(rec3.sha256, hash2m);
    if (process.platform === 'linux') {
      assert.equal(fixHandle.stats.fastPathFdRecovered, 1);
    }

    // 5. Multi-field FormData passes through untouched as multipart/form-data.
    const fdMulti = new FormData();
    fdMulti.append('file', new Blob([Buffer.from('abc')]), 'a.txt');
    fdMulti.append('extra', 'meta');
    const r4 = await fetch(`http://127.0.0.1:${port}/v1/upload`, {
      method: 'POST',
      body: fdMulti,
    });
    assert.equal(r4.status, 200);
    const rec4 = received[received.length - 1];
    assert.ok(rec4.contentType.startsWith('multipart/form-data'), `Expected multipart, got ${rec4.contentType}`);

    // 6. Pre-aborted AbortSignal rejects immediately without uploading.
    const ac1 = new AbortController();
    ac1.abort(new DOMException('pre-aborted', 'AbortError'));
    const fdAbort1 = new FormData();
    fdAbort1.append('file', await fs.openAsBlob(file5m), 'voiceover.wav');
    await assert.rejects(
      () =>
        fetch(`http://127.0.0.1:${port}/v1/upload`, {
          method: 'POST',
          body: fdAbort1,
          signal: ac1.signal,
        }),
      (err) => err && err.name === 'AbortError'
    );

    // 7. Mid-upload AbortSignal.timeout aborts cleanly.
    slowMode = true;
    const fdAbort2 = new FormData();
    fdAbort2.append('file', await fs.openAsBlob(file5m), 'voiceover.wav');
    await assert.rejects(
      () =>
        fetch(`http://127.0.0.1:${port}/v1/upload`, {
          method: 'POST',
          body: fdAbort2,
          signal: AbortSignal.timeout(40),
        }),
      (err) => err && (err.name === 'TimeoutError' || err.name === 'AbortError')
    );
    slowMode = false;

    // 8. Clean uninstall restores fetch back to H10 vfSseCoalesceFetch and restores fs/FormData.
    assert.equal(fixHandle.uninstall(), true);
    assert.equal(globalThis.fetch, fetchAfterSse);
    assert.equal(fs.openAsBlob, baseOpenAsBlob);
    assert.equal(FormData.prototype.append, baseAppend);
    assert.equal(FormData.prototype.set, baseSet);
    assert.equal(FormData.prototype.delete, baseDelete);

    // Clean up H10 too.
    assert.equal(sseHandle.uninstall(), true);
    assert.equal(globalThis.fetch, baseFetch);

    console.log('ALL vf-upload-fix TESTS PASSED', {
      platform: process.platform,
      stats: fixHandle.stats,
    });
  } finally {
    try { fixHandle.uninstall(); } catch {}
    try { sseHandle.uninstall(); } catch {}
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});

