'use strict';
// vf-custom:vf-openasblob-fast-v1 (2026-11-29)
// Fast in-memory Blob path for fs.openAsBlob(path, options) on small/medium files (<= 25 MiB).
//
// Root cause:
// Node.js 22's native fs.openAsBlob() returns a lazy FileBlob whose BlobReader reads files in
// hardcoded 64 KiB chunks. Under PID 21's busy event loop, uploading a 7-11 MiB STT audio clip
// (trim-batch-*.mp3) to external APIs (Replicate /v1/files, OpenSpeaker /v1/task/speech-to-text,
// ElevenLabs /v1/speech-to-text, GPU worker PUT /v1/files) takes ~160 sequential event-loop
// turns (252-300 s, triggering 300 s Replicate timeouts) instead of seconds.
// Furthermore, fs.promises.readFile() itself loops in 512 KiB chunks (~15 turns = 20-33 s
// under PID 21 event-loop lag), whereas a single-shot fh.read(buf, 0, size + 1, 0) reads the
// entire <= 25 MiB file in ONE pread syscall.
//
// Fix:
// Wrap fs.openAsBlob(filePath, options):
// - stat(filePath) first.
// - If it is a regular file with 0 < size <= maxBytes (default 25 MiB = 26,214,400 bytes,
//   configurable via options.maxBytes or VF_OPENASBLOB_FAST_MAX_BYTES), read it in a single
//   fh.read() syscall (falling back to fs.promises.readFile if needed) and return
//   new Blob([buf], { type: options?.type || '' }).
// - Files > maxBytes (e.g. 400-1150 MiB voiceover.wav), empty files, non-files, invalid option
//   types, or any stat/read error seamlessly fall back to origOpenAsBlob(filePath, options).
// - Layers cleanly in either order with vf-upload-fix.cjs (whose inMemoryMaxBytes is 32 MiB >= 25 MiB).
// - 100% reversible via globalThis.__vfOpenAsBlobFast.uninstall().

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const VERSION = 'vf-openasblob-fast-v1';
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB = 26,214,400 bytes

// vf-custom:buffer-release-v1 (2026-12-14): the read buffer is handed back the moment the Blob has copied it.
// Without this it stays counted as Buffer memory until a full garbage collection (see buffer-release.cjs).
let releaseBuffer = () => false;
try { releaseBuffer = require('./buffer-release.cjs').release; } catch {}

function parseMaxBytes(explicit, env = process.env) {
  if (explicit !== undefined && explicit !== null) {
    const n = Number(explicit);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  const raw = env && env.VF_OPENASBLOB_FAST_MAX_BYTES;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number.parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_MAX_BYTES;
}

function safeBasename(filePath) {
  try {
    if (typeof filePath === 'string') return path.basename(filePath);
    if (Buffer.isBuffer(filePath)) return path.basename(filePath.toString('utf8'));
    if (filePath instanceof URL) return path.basename(fileURLToPath(filePath));
  } catch {}
  return null;
}

async function readWholeFileFast(promisesApi, filePath, expectedSize) {
  if (typeof promisesApi.open !== 'function') {
    return promisesApi.readFile(filePath);
  }
  const fh = await promisesApi.open(filePath, 'r');
  try {
    // Allocate expectedSize + 1 so a single pread() proves EOF when bytesRead === expectedSize,
    // and detects concurrent file growth if bytesRead > expectedSize.
    const cap = expectedSize + 1;
    const buf = Buffer.allocUnsafe(cap);
    let offset = 0;
    while (offset < expectedSize) {
      const { bytesRead } = await fh.read(buf, offset, cap - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > expectedSize) {
        // File grew concurrently after stat -> fall back to readFile for exact full contents.
        return promisesApi.readFile(filePath);
      }
    }
    return buf.subarray(0, offset);
  } finally {
    await fh.close().catch(() => {});
  }
}

function install({
  fsModule = fs,
  fsPromises = null,
  maxBytes = undefined,
  publishGlobal = true,
} = {}) {
  if (publishGlobal && globalThis.__vfOpenAsBlobFast?.active) {
    return globalThis.__vfOpenAsBlobFast;
  }

  const origOpenAsBlob =
    fsModule && typeof fsModule.openAsBlob === 'function' ? fsModule.openAsBlob : null;
  if (!origOpenAsBlob) {
    return null;
  }

  const promisesApi = fsPromises || fsModule.promises || fs.promises;
  if (
    !promisesApi ||
    typeof promisesApi.stat !== 'function' ||
    typeof promisesApi.readFile !== 'function'
  ) {
    return null;
  }

  let limitBytes = parseMaxBytes(maxBytes);
  let active = true;

  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    maxBytes: limitBytes,
    wrappedPrevName: origOpenAsBlob.name || null,
    fastBlobs: 0,
    fastBytes: 0,
    passthroughLarge: 0,
    passthroughOther: 0,
    fallbacks: 0,
    lastFast: null,
    lastLarge: null,
  };

  const hadOwnOpenAsBlob = Object.prototype.hasOwnProperty.call(fsModule, 'openAsBlob');

  const wrappedOpenAsBlob = async function vfOpenAsBlobFast(filePath, options) {
    if (!active) {
      return origOpenAsBlob.call(this, filePath, options);
    }

    // Preserve exact native error behavior if invalid options type is passed.
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      stats.fallbacks++;
      return origOpenAsBlob.call(this, filePath, options);
    }

    let st;
    try {
      st = await promisesApi.stat(filePath);
    } catch {
      stats.fallbacks++;
      return origOpenAsBlob.call(this, filePath, options);
    }

    if (!st || typeof st.isFile !== 'function' || !st.isFile() || !Number.isFinite(st.size) || st.size <= 0) {
      stats.passthroughOther++;
      return origOpenAsBlob.call(this, filePath, options);
    }

    if (st.size > limitBytes) {
      stats.passthroughLarge++;
      stats.lastLarge = {
        at: new Date().toISOString(),
        file: safeBasename(filePath),
        bytes: st.size,
      };
      return origOpenAsBlob.call(this, filePath, options);
    }

    const t0 = Date.now();
    try {
      const buf = await readWholeFileFast(promisesApi, filePath, st.size);
      const type =
        options && options.type !== undefined ? String(options.type) : '';
      const blob = new Blob([buf], { type });
      stats.fastBlobs++;
      stats.fastBytes += buf.byteLength;
      stats.lastFast = {
        at: new Date().toISOString(),
        file: safeBasename(filePath),
        bytes: buf.byteLength,
        elapsedMs: Date.now() - t0,
      };
      releaseBuffer(buf, 'openAsBlob');
      return blob;
    } catch {
      stats.fallbacks++;
      return origOpenAsBlob.call(this, filePath, options);
    }
  };

  fsModule.openAsBlob = wrappedOpenAsBlob;

  function setMaxBytes(nextMaxBytes) {
    const n = Number(nextMaxBytes);
    if (!Number.isFinite(n) || n <= 0) {
      throw new RangeError('maxBytes must be a positive finite number');
    }
    limitBytes = Math.floor(n);
    stats.maxBytes = limitBytes;
    return limitBytes;
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    if (fsModule.openAsBlob === wrappedOpenAsBlob) {
      if (hadOwnOpenAsBlob) fsModule.openAsBlob = origOpenAsBlob;
      else delete fsModule.openAsBlob;
    }
    if (publishGlobal && globalThis.__vfOpenAsBlobFast === api) {
      delete globalThis.__vfOpenAsBlobFast;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    setMaxBytes,
    uninstall,
  };

  if (publishGlobal) {
    globalThis.__vfOpenAsBlobFast = api;
  }
  return api;
}

module.exports = {
  install,
  VERSION,
  DEFAULT_MAX_BYTES,
};
