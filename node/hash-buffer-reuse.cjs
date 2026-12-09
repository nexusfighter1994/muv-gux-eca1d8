'use strict';
// File hashes (segment and chunk checkpoints, final file) without a new 1 MB Buffer per block (2026-11-30).
//
// Measured on the API (rp/gcwhy2-install.js, 64 s): the cooperative hasher (final-hash.cjs) reads through an
// fs.ReadStream with a 1 MiB block size, and a ReadStream allocates a fresh Buffer for every read: 775 Buffers of
// 1 MB, 12.1 MB per second, 92 % of all big Buffers the API creates. V8 starts a full garbage collection as soon as
// Buffer memory is 64 MB above its low; with this churn that happened every ~9 s (1.4-1.8 s pause each, 18 % of
// the API's time in that minute).
//
// Same work, no churn: one module-wide block buffer. A block is read and fed to the hash without giving up the
// thread in between, so every running hash can share the buffer. The timing stays what final-hash.cjs chose: read
// synchronously, hand the thread back after 16 ms of work. The digest is the same SHA-256 hex string.
const nativeFs = require('node:fs');
const crypto = require('node:crypto');

const VERSION = 'hash-buffer-reuse-v1';
const BLOCK_BYTES = 1024 * 1024;
const SLICE_MS = 16;

function createReusingHasher(original, { fs = nativeFs, now = () => performance.now(), blockBytes = BLOCK_BYTES, sliceMs = SLICE_MS,
  yieldTurn = () => new Promise(resolve => setImmediate(resolve)), enabled = () => true } = {}) {
  if (typeof original !== 'function') throw new TypeError('original hasher must be a function');
  if (original.hashBufferReuseVersion === VERSION) return original;
  if (!Number.isInteger(blockBytes) || blockBytes < 4096) throw new RangeError('blockBytes must be an integer of at least 4096');
  const buffer = Buffer.allocUnsafeSlow(blockBytes);
  const stats = { version: VERSION, files: 0, mb: 0, yields: 0, errors: 0, delegated: 0, active: 0, lastError: null, lastFileAt: null };
  let bytesTotal = 0;
  const open = file => new Promise((resolve, reject) => fs.open(file, 'r', (error, fd) => (error ? reject(error) : resolve(fd))));
  const close = fd => new Promise(resolve => fs.close(fd, () => resolve()));

  async function hashFile(file) {
    if (!enabled()) { stats.delegated += 1; return Reflect.apply(original, this, arguments); }
    stats.active += 1;
    let fd = null;
    try {
      fd = await open(file);
      const hash = crypto.createHash('sha256');
      let position = 0;
      let sliceStarted = now();
      for (;;) {
        // No await between the read and the update: the shared buffer is consumed before any other hash can run.
        const bytes = fs.readSync(fd, buffer, 0, blockBytes, position);
        if (bytes === 0) break;
        hash.update(bytes === blockBytes ? buffer : buffer.subarray(0, bytes));
        position += bytes;
        if (now() - sliceStarted >= sliceMs) {
          stats.yields += 1;
          await yieldTurn();
          sliceStarted = now();
        }
      }
      stats.files += 1;
      bytesTotal += position;
      stats.mb = Math.round(bytesTotal / 1048576);
      stats.lastFileAt = Date.now();
      return hash.digest('hex');
    } catch (error) {
      stats.errors += 1;
      stats.lastError = String((error && error.message) || error).slice(0, 200);
      throw error;
    } finally {
      stats.active -= 1;
      if (fd !== null) await close(fd);
    }
  }
  Object.defineProperties(hashFile, {
    hashBufferReuseVersion: { value: VERSION },
    originalHasher: { value: original },
    stats: { value: stats },
    // Keeps what other code may read from the wrapped hasher.
    finalHashVersion: { value: original.finalHashVersion },
    originalFinalHasher: { value: original.originalFinalHasher },
  });
  return hashFile;
}

module.exports = { VERSION, BLOCK_BYTES, SLICE_MS, createReusingHasher };
