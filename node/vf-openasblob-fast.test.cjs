'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fastMod = require('./vf-openasblob-fast.cjs');
const uploadFix = require('./vf-upload-fix.cjs');

async function startMockFflowServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        size: body.length,
        sha256: crypto.createHash('sha256').update(body).digest('hex'),
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, download_url: 'http://127.0.0.1/ok' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, port, received };
}

function makeIsolatedFs() {
  return {
    openAsBlob: fs.openAsBlob,
    promises: fs.promises,
    statSync: fs.statSync,
    readdirSync: fs.readdirSync,
    readlinkSync: fs.readlinkSync,
  };
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-openasblob-fast-test-'));
  const smallBytes = crypto.randomBytes(128 * 1024 + 37); // ~128 KiB
  const largeBytes = crypto.randomBytes(512 * 1024 + 19); // ~512 KiB
  const smallSha = crypto.createHash('sha256').update(smallBytes).digest('hex');
  const largeSha = crypto.createHash('sha256').update(largeBytes).digest('hex');

  const smallFile = path.join(tmpDir, 'trim-batch-1.mp3');
  const largeFile = path.join(tmpDir, 'voiceover-large.wav');
  const emptyFile = path.join(tmpDir, 'empty.mp3');
  const missingFile = path.join(tmpDir, 'does-not-exist.mp3');

  fs.writeFileSync(smallFile, smallBytes);
  fs.writeFileSync(largeFile, largeBytes);
  fs.writeFileSync(emptyFile, Buffer.alloc(0));

  try {
    // 1. Core fast path: string / Buffer / URL, type handling, arrayBuffer(), FormData serialization
    {
      const isoFs = makeIsolatedFs();
      let origCalls = 0;
      const nativeOpen = isoFs.openAsBlob;
      isoFs.openAsBlob = async function spyOpen(p, opts) {
        origCalls++;
        return nativeOpen.call(fs, p, opts);
      };

      const api = fastMod.install({
        fsModule: isoFs,
        maxBytes: 256 * 1024, // 256 KiB cap for test
        publishGlobal: false,
      });
      assert.equal(api.active, true);
      assert.equal(api.stats.maxBytes, 256 * 1024);
      assert.equal(api.stats.wrappedPrevName, 'spyOpen');

      // String path, default type
      const b1 = await isoFs.openAsBlob(smallFile);
      assert.equal(b1 instanceof Blob, true);
      assert.equal(b1.size, smallBytes.length);
      assert.equal(b1.type, '');
      const ab1 = Buffer.from(await b1.arrayBuffer());
      assert.equal(ab1.equals(smallBytes), true);
      assert.equal(origCalls, 0);
      assert.equal(api.stats.fastBlobs, 1);
      assert.equal(api.stats.fastBytes, smallBytes.length);
      assert.equal(api.stats.lastFast.file, 'trim-batch-1.mp3');

      // Buffer path + explicit uppercase MIME type (normalized per Blob spec)
      const b2 = await isoFs.openAsBlob(Buffer.from(smallFile), { type: 'AUDIO/MPEG' });
      assert.equal(b2.size, smallBytes.length);
      assert.equal(b2.type, 'audio/mpeg');
      assert.equal(Buffer.from(await b2.arrayBuffer()).equals(smallBytes), true);

      // URL path + FormData multipart serialization (exact Replicate/OpenSpeaker pattern)
      const b3 = await isoFs.openAsBlob(pathToFileURL(smallFile), { type: 'audio/mpeg' });
      const fd = new FormData();
      fd.append('content', b3, path.basename(smallFile));
      const serialized = Buffer.from(await new Response(fd).arrayBuffer());
      assert.ok(serialized.includes(Buffer.from('filename="trim-batch-1.mp3"')));
      assert.ok(serialized.includes(smallBytes));
      assert.equal(api.stats.fastBlobs, 3);
      assert.equal(origCalls, 0);

      // 2. Large file (> maxBytes) falls back to origOpenAsBlob
      const bLarge = await isoFs.openAsBlob(largeFile, { type: 'audio/wav' });
      assert.equal(origCalls, 1);
      assert.equal(api.stats.passthroughLarge, 1);
      assert.equal(api.stats.lastLarge.file, 'voiceover-large.wav');
      assert.equal(api.stats.lastLarge.bytes, largeBytes.length);
      assert.equal(bLarge.size, largeBytes.length);
      assert.equal(bLarge.type, 'audio/wav');
      assert.equal(Buffer.from(await bLarge.arrayBuffer()).equals(largeBytes), true);

      // 3. Empty file (0 bytes) and directory fall back to origOpenAsBlob
      const bEmpty = await isoFs.openAsBlob(emptyFile);
      assert.equal(origCalls, 2);
      assert.equal(api.stats.passthroughOther, 1);
      assert.equal(bEmpty.size, 0);

      // 4. Missing file falls back to origOpenAsBlob and matches native fs.openAsBlob error
      let nativeMissingErr = null;
      try {
        await fs.openAsBlob(missingFile);
      } catch (e) {
        nativeMissingErr = e;
      }
      assert.ok(nativeMissingErr, 'native fs.openAsBlob must reject on missing file');
      await assert.rejects(
        () => isoFs.openAsBlob(missingFile),
        (err) => err && err.name === nativeMissingErr.name && err.code === nativeMissingErr.code
      );
      assert.equal(origCalls, 3);
      assert.equal(api.stats.fallbacks, 1);

      // 5. Invalid options type falls back to origOpenAsBlob and preserves ERR_INVALID_ARG_TYPE
      await assert.rejects(
        () => isoFs.openAsBlob(smallFile, 'not-an-object'),
        (err) => err && err.code === 'ERR_INVALID_ARG_TYPE'
      );
      assert.equal(origCalls, 4);
      assert.equal(api.stats.fallbacks, 2);

      // 6. setMaxBytes runtime adjustment
      assert.equal(api.setMaxBytes(1024 * 1024), 1024 * 1024);
      const bLargeNowFast = await isoFs.openAsBlob(largeFile);
      assert.equal(origCalls, 4); // did NOT call orig
      assert.equal(api.stats.fastBlobs, 4);
      assert.equal(Buffer.from(await bLargeNowFast.arrayBuffer()).equals(largeBytes), true);

      // 7. uninstall() restores original and is idempotent
      assert.equal(api.uninstall(), true);
      assert.equal(api.uninstall(), false);
      assert.equal(api.active, false);
      assert.equal(api.stats.active, false);
      await isoFs.openAsBlob(smallFile);
      assert.equal(origCalls, 5);
    }

    // 8. readFile failure seamlessly falls back to origOpenAsBlob
    {
      const isoFs = makeIsolatedFs();
      let origCalls = 0;
      const nativeOpen = isoFs.openAsBlob;
      isoFs.openAsBlob = async function spyOpen(p, opts) {
        origCalls++;
        return nativeOpen.call(fs, p, opts);
      };
      const flakyPromises = {
        stat: (...a) => fs.promises.stat(...a),
        readFile: async () => {
          throw new Error('simulated readFile failure');
        },
      };
      const api = fastMod.install({
        fsModule: isoFs,
        fsPromises: flakyPromises,
        maxBytes: 256 * 1024,
        publishGlobal: false,
      });
      const blob = await isoFs.openAsBlob(smallFile);
      assert.equal(origCalls, 1);
      assert.equal(api.stats.fallbacks, 1);
      assert.equal(api.stats.fastBlobs, 0);
      assert.equal(Buffer.from(await blob.arrayBuffer()).equals(smallBytes), true);
      api.uninstall();
    }

    // 9. Compatibility with vf-upload-fix.cjs in BOTH install orders
    const mock = await startMockFflowServer();
    try {
      // Order A (live PID 21 hot-install order): vf-upload-fix FIRST, vf-openasblob-fast SECOND
      {
        const isoFs = makeIsolatedFs();
        const fakeGlobal = { fetch: globalThis.fetch };
        const upApi = uploadFix.install({
          target: fakeGlobal,
          fsModule: isoFs,
          allowedPorts: [mock.port],
          inMemoryMaxBytes: 32 * 1024 * 1024,
        });
        const fastApi = fastMod.install({
          fsModule: isoFs,
          maxBytes: 256 * 1024,
          publishGlobal: false,
        });

        // Small file -> fastBlob -> vf-upload-fix handles via fastPathMemory
        const fdSmall = new FormData();
        fdSmall.append('file', await isoFs.openAsBlob(smallFile), 'trim-batch-1.mp3');
        const rSmall = await fakeGlobal.fetch(`http://127.0.0.1:${mock.port}/v1/upload`, {
          method: 'POST',
          body: fdSmall,
        });
        assert.equal(rSmall.status, 200);
        assert.equal(fastApi.stats.fastBlobs, 1);
        assert.equal(upApi.stats.fastPathMemory, 1);
        assert.equal(mock.received[mock.received.length - 1].sha256, smallSha);
        assert.equal(mock.received[mock.received.length - 1].contentType, 'application/octet-stream');

        // Large file -> passthrough to vfUploadFixOpenAsBlob -> tracked -> fastPathFile
        const fdLarge = new FormData();
        fdLarge.append('file', await isoFs.openAsBlob(largeFile), 'voiceover-large.wav');
        const rLarge = await fakeGlobal.fetch(`http://127.0.0.1:${mock.port}/v1/upload`, {
          method: 'POST',
          body: fdLarge,
        });
        assert.equal(rLarge.status, 200);
        assert.equal(fastApi.stats.passthroughLarge, 1);
        assert.equal(upApi.stats.fastPathFile, 1);
        assert.equal(mock.received[mock.received.length - 1].sha256, largeSha);

        fastApi.uninstall();
        upApi.uninstall();
      }

      // Order B (boot custom.mjs order): vf-openasblob-fast FIRST, vf-upload-fix SECOND
      {
        const isoFs = makeIsolatedFs();
        const fakeGlobal = { fetch: globalThis.fetch };
        const fastApi = fastMod.install({
          fsModule: isoFs,
          maxBytes: 256 * 1024,
          publishGlobal: false,
        });
        const upApi = uploadFix.install({
          target: fakeGlobal,
          fsModule: isoFs,
          allowedPorts: [mock.port],
          inMemoryMaxBytes: 32 * 1024 * 1024,
        });

        // Small file -> fastBlob -> ALSO tracked by vf-upload-fix -> fastPathFile!
        const fdSmall = new FormData();
        fdSmall.append('file', await isoFs.openAsBlob(smallFile), 'trim-batch-1.mp3');
        const rSmall = await fakeGlobal.fetch(`http://127.0.0.1:${mock.port}/v1/upload`, {
          method: 'POST',
          body: fdSmall,
        });
        assert.equal(rSmall.status, 200);
        assert.equal(fastApi.stats.fastBlobs, 1);
        assert.equal(upApi.stats.blobsTracked, 1);
        assert.equal(upApi.stats.fastPathFile, 1);
        assert.equal(mock.received[mock.received.length - 1].sha256, smallSha);

        // Large file -> passthroughLarge -> tracked -> fastPathFile!
        const fdLarge = new FormData();
        fdLarge.append('file', await isoFs.openAsBlob(largeFile), 'voiceover-large.wav');
        const rLarge = await fakeGlobal.fetch(`http://127.0.0.1:${mock.port}/v1/upload`, {
          method: 'POST',
          body: fdLarge,
        });
        assert.equal(rLarge.status, 200);
        assert.equal(fastApi.stats.passthroughLarge, 1);
        assert.equal(upApi.stats.blobsTracked, 2);
        assert.equal(upApi.stats.fastPathFile, 2);
        assert.equal(mock.received[mock.received.length - 1].sha256, largeSha);

        // Uninstall in reverse or same order both safe
        fastApi.uninstall();
        upApi.uninstall();
      }
    } finally {
      await new Promise((resolve) => mock.server.close(resolve));
    }

    // 10. Single-shot fh.read verifies > 512 KiB file is read in 1 read() call (not 512 KiB chunks)
    {
      const big2mb = crypto.randomBytes(2 * 1024 * 1024 + 13);
      const big2mbFile = path.join(tmpDir, 'trim-batch-2mb.mp3');
      fs.writeFileSync(big2mbFile, big2mb);
      let readCalls = 0;
      const countingPromises = {
        stat: (...a) => fs.promises.stat(...a),
        readFile: (...a) => fs.promises.readFile(...a),
        open: async (...a) => {
          const fh = await fs.promises.open(...a);
          const origRead = fh.read.bind(fh);
          fh.read = async (...ra) => {
            readCalls++;
            return origRead(...ra);
          };
          return fh;
        },
      };
      const isoFs = makeIsolatedFs();
      const api = fastMod.install({
        fsModule: isoFs,
        fsPromises: countingPromises,
        maxBytes: 4 * 1024 * 1024,
        publishGlobal: false,
      });
      const b = await isoFs.openAsBlob(big2mbFile, { type: 'audio/mpeg' });
      assert.equal(readCalls, 1, `expected 1 single-shot read call for 2 MiB file, got ${readCalls}`);
      assert.equal(b.size, big2mb.length);
      assert.equal(Buffer.from(await b.arrayBuffer()).equals(big2mb), true);
      api.uninstall();
    }

    // 11. Global publish + idempotency
    {
      const isoFs = makeIsolatedFs();
      delete globalThis.__vfOpenAsBlobFast;
      const a1 = fastMod.install({ fsModule: isoFs, publishGlobal: true });
      const a2 = fastMod.install({ fsModule: isoFs, publishGlobal: true });
      assert.strictEqual(a1, a2);
      assert.strictEqual(globalThis.__vfOpenAsBlobFast, a1);
      assert.equal(a1.stats.maxBytes, fastMod.DEFAULT_MAX_BYTES);
      a1.uninstall();
      assert.equal(globalThis.__vfOpenAsBlobFast, undefined);
    }

    console.log('ALL vf-openasblob-fast TESTS PASSED (11/11)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
