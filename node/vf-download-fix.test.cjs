'use strict';
// Unit tests for vf-download-fix.cjs (run with: node vf-download-fix.test.cjs).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const mod = require('./vf-download-fix.cjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function startMockFflow(payload, { expectedAuth = 'Bearer secret-token', dropMidway = false } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/v1/download/outputs/audio/normalize/test.wav' || req.url === '/v1/jobs/job_123/download') {
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': String(payload.length),
        });
        if (dropMidway) {
          res.write(payload.subarray(0, 128 * 1024));
          setTimeout(() => req.socket.destroy(), 10);
          return;
        }
        // Stream in 64 KiB chunks just like Starlette FileResponse
        let off = 0;
        const pump = () => {
          while (off < payload.length) {
            const end = Math.min(off + 65536, payload.length);
            const ok = res.write(payload.subarray(off, end));
            off = end;
            if (!ok) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

(async () => {
  await test('matchLocalFflowDownloadUrl matches only local fflow download paths', () => {
    const ports = new Set([8091]);
    assert.ok(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8091/v1/download/outputs/audio/normalize/abc.wav', ports));
    assert.ok(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8091/v1/download/inputs/foo.mp3', ports));
    assert.ok(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8091/v1/jobs/job_xyz/download', ports));
    assert.equal(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8091/v1/jobs/job_xyz?wait=20', ports), null);
    assert.equal(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8091/v1/upload', ports), null);
    assert.equal(mod.matchLocalFflowDownloadUrl('https://127.0.0.1:8091/v1/download/outputs/a.wav', ports), null);
    assert.equal(mod.matchLocalFflowDownloadUrl('http://10.0.0.5:8091/v1/download/outputs/a.wav', ports), null);
    assert.equal(mod.matchLocalFflowDownloadUrl('http://127.0.0.1:8000/v1/download/outputs/a.wav', ports), null);
  });

  await test('coalesces 64 KiB server chunks into 4 MiB chunks with exact SHA-256 & auth parity', async () => {
    const payload = crypto.randomBytes(10 * 1024 * 1024 + 12345); // ~10 MiB
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
    const { server, port } = await startMockFflow(payload);

    const fakeTarget = { fetch: globalThis.fetch };
    const fakeFs = {
      createWriteStream: fs.createWriteStream.bind(fs),
      createReadStream: fs.createReadStream.bind(fs),
    };
    const handle = mod.install({
      target: fakeTarget,
      fsModule: fakeFs,
      allowedPorts: new Set([port]),
      chunkBytes: 4 * 1024 * 1024,
      fsHwmBytes: 4 * 1024 * 1024,
    });

    try {
      // 1. Wrong auth -> exact 401 parity (never bypasses auth!)
      const unauth = await fakeTarget.fetch(`http://127.0.0.1:${port}/v1/download/outputs/audio/normalize/test.wav`, {
        headers: { Authorization: 'Bearer wrong' },
      });
      assert.equal(unauth.status, 401);
      await unauth.text();

      // 2. Valid auth -> exact bytes, coalesced chunks (<= 4 chunks instead of 161!)
      const res = await fakeTarget.fetch(`http://127.0.0.1:${port}/v1/download/outputs/audio/normalize/test.wav`, {
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.equal(res.status, 200);
      assert.equal(Number(res.headers.get('content-length')), payload.length);

      let chunkCount = 0;
      const tmpFile = path.join(os.tmpdir(), `vf-dl-test-${Date.now()}.wav.download`);
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          chunkCount++;
          cb(null, chunk);
        },
      });
      const ws = fakeFs.createWriteStream(tmpFile, { mode: 0o600 });
      assert.equal(ws.writableHighWaterMark, 4 * 1024 * 1024);
      await pipeline(Readable.fromWeb(res.body), counter, ws);

      assert.ok(chunkCount <= 4, `Expected <= 4 coalesced chunks, got ${chunkCount}`);

      // Verify boosted fs.createReadStream hashes exact same SHA-256
      const renamed = tmpFile.replace(/\.download$/, '');
      fs.renameSync(tmpFile, renamed);
      const rs = fakeFs.createReadStream(renamed);
      assert.equal(rs.readableHighWaterMark, 4 * 1024 * 1024);
      const hash = crypto.createHash('sha256');
      await new Promise((resolve, reject) => {
        rs.on('data', (c) => hash.update(c));
        rs.on('end', resolve);
        rs.on('error', reject);
      });
      assert.equal(hash.digest('hex'), expectedHash);
      fs.rmSync(renamed, { force: true });

      assert.equal(handle.stats.fastCompleted, 2);
      assert.equal(handle.stats.writeStreamBoosted, 1);
      assert.equal(handle.stats.readStreamBoosted, 1);
    } finally {
      handle.uninstall();
      server.close();
    }
  });

  await test('premature close surfaces ECONNRESET so Pb() retries cleanly (no silent truncation)', async () => {
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    const { server, port } = await startMockFflow(payload, { dropMidway: true });
    const fakeTarget = { fetch: globalThis.fetch };
    const handle = mod.install({
      target: fakeTarget,
      fsModule: { createWriteStream: fs.createWriteStream, createReadStream: fs.createReadStream },
      allowedPorts: new Set([port]),
      chunkBytes: 4 * 1024 * 1024,
    });

    try {
      const res = await fakeTarget.fetch(`http://127.0.0.1:${port}/v1/jobs/job_123/download`, {
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.equal(res.status, 200);
      await assert.rejects(async () => {
        const reader = res.body.getReader();
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      }, (err) => err && (err.code === 'ECONNRESET' || /closed|premature|aborted/i.test(err.message)));
      assert.equal(handle.stats.fastErrors, 1);
    } finally {
      handle.uninstall();
      server.close();
    }
  });

  await test('uninstall cleanly restores fetch, createReadStream, and createWriteStream', () => {
    const origF = async () => 'orig';
    const origW = () => 'w';
    const origR = () => 'r';
    const fakeTarget = { fetch: origF };
    const fakeFs = { createWriteStream: origW, createReadStream: origR };
    const handle = mod.install({ target: fakeTarget, fsModule: fakeFs });
    assert.notEqual(fakeTarget.fetch, origF);
    assert.notEqual(fakeFs.createWriteStream, origW);
    assert.notEqual(fakeFs.createReadStream, origR);
    assert.equal(handle.uninstall(), true);
    assert.equal(fakeTarget.fetch, origF);
    assert.equal(fakeFs.createWriteStream, origW);
    assert.equal(fakeFs.createReadStream, origR);
  });

  console.log(`\nALL ${passed} TESTS PASSED`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
