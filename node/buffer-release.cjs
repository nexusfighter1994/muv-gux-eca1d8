'use strict';
// vf-custom:buffer-release-v1 (2026-12-14)
// Why: V8 12.4 starts a full garbage collection whenever Buffer memory stands 64 MB above its lowest value since
// the last one ("external memory pressure"; there is no flag for that limit). A big temporary Buffer that lives
// longer than about two young collections is only given back by such a full collection, so every 64 MB of them
// costs one. On 14.12.2026 the API ran a full collection every 7 s (about half of the main thread at a 3.5 GB heap);
// the biggest source was whole files read into memory for uploads (135 MB per minute).
// What: release(view) detaches the ArrayBuffer behind a Buffer the caller is DONE with (ArrayBuffer.transfer(0)).
// V8 frees the bytes and lowers its counter at once, no collection needed. Stand-alone proof
// (tests/buffer-release.gc-proof.cjs): 24 full collections in 30 s without, 4 with.
// The caller's duty: nothing may read the bytes afterwards and no write or other native call may still use them.
// Only dedicated buffers of at least 256 KiB are released, so Node's shared 8 KiB pool can never be hit.
// Off: /data/runtime/vf-buffer-release.json {"enabled": false} (read every 30 s) or globalThis.__vfBufferRelease.state.enabled = false.

const fs = require('node:fs');

const VERSION = 'buffer-release-v1';
const MIN_BYTES = 256 * 1024;
const KNOB = process.env.VF_BUFFER_RELEASE_KNOB || '/data/runtime/vf-buffer-release.json';

const state = globalThis.__vfBufferRelease?.state || { enabled: true, knobAt: 0 };
const stats = globalThis.__vfBufferRelease?.stats || {
  version: VERSION, since: new Date().toISOString(), released: 0, bytes: 0, skipped: 0, errors: 0, lastError: null, sites: {},
};

function readKnob(now) {
  state.knobAt = now;
  fs.readFile(KNOB, 'utf8', (error, text) => {
    if (error) { if (error.code === 'ENOENT') state.enabled = true; return; }
    try { state.enabled = JSON.parse(text).enabled !== false; } catch {}
  });
}

function release(view, site = 'other') {
  try {
    const now = Date.now();
    if (now - state.knobAt > 30000) readKnob(now);
    if (!state.enabled || !view) return false;
    const buffer = ArrayBuffer.isView(view) ? view.buffer : view;
    if (!(buffer instanceof ArrayBuffer) || typeof buffer.transfer !== 'function' || buffer.detached
      || buffer.byteLength < MIN_BYTES) { stats.skipped += 1; return false; }
    const bytes = buffer.byteLength;
    buffer.transfer(0);
    stats.released += 1; stats.bytes += bytes;
    const s = stats.sites[site] || (stats.sites[site] = { released: 0, bytes: 0 });
    s.released += 1; s.bytes += bytes;
    return true;
  } catch (error) {
    stats.errors += 1; stats.lastError = String(error?.message || error).slice(0, 200);
    return false;
  }
}

if (!globalThis.__vfBufferRelease) {
  Object.defineProperty(globalThis, '__vfBufferRelease', { value: { version: VERSION, state, stats, release }, configurable: true, writable: true });
}

module.exports = { release, stats, state, VERSION, MIN_BYTES };
