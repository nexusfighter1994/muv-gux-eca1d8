'use strict';
// vf-custom:vf-sse-fast-scan-v1 (H23, 2026-11-29)
// Problem: Native OJs() inside async function* $O() (index.mjs:17315) checks whether each SSE
// chunk contains any non-whitespace character after "data:" so the idle timer can be reset.
// Native OJs() runs `for (let o of String(r || ""))` and `/\s/u.test(o)` on EVERY SINGLE
// CHARACTER of multi-megabyte SSE chunks (including 4-8 MB base64 PNGs streamed by cli-proxy /
// openlux, totaling 17.7+ GB), NEVER short-circuiting even after finding data!
// Minor-GC-inclusive HeapProfiler proved $O() allocated 118.1 MB / 2.5s (~47 MB/s), driving
// 64-68% stop-the-world V8 Major GC (2.2-3.4s freezes) and starving :8000 /api/health.
//
// Fix (100% semantically identical to native OJs(), 100% reversible via uninstall()):
//   Jump directly to the next \n or \r via native C++ String.prototype.indexOf once "data:" has
//   seen any non-whitespace character (or once a line is in state "other"), and use charCodeAt
//   for ASCII fast path (exact /\s/u fallback for non-ASCII code points). Zero allocations per char!

const VERSION = 'vf-sse-fast-scan-v1';

function createFastSseScan({ origOJs, publishGlobal = true } = {}) {
  if (typeof origOJs !== 'function') {
    throw new TypeError('vf-sse-fast-scan requires origOJs function');
  }

  let active = true;
  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    active: true,
    scannersCreated: 0,
    chunksScanned: 0,
    charsScanned: 0,
    fastSkips: 0,
    hits: 0,
  };

  function nextLineBreak(s, from) {
    const nl = s.indexOf('\n', from);
    const cr = s.indexOf('\r', from);
    if (nl === -1) return cr;
    if (cr === -1) return nl;
    return nl < cr ? nl : cr;
  }

  function wrappedOJs() {
    if (!active) return origOJs();
    stats.scannersCreated++;
    let field = '';
    let state = 'field';

    return function fastScanChunk(raw) {
      const s = typeof raw === 'string' ? raw : String(raw || '');
      const len = s.length;
      stats.chunksScanned++;
      stats.charsScanned += len;
      if (len === 0) return false;

      let found = false;
      let i = 0;
      while (i < len) {
        if (state === 'data') {
          if (found) {
            stats.fastSkips++;
            const br = nextLineBreak(s, i);
            if (br === -1) {
              stats.hits++;
              return true;
            }
            field = '';
            state = 'field';
            i = br + 1;
            continue;
          }
          const ch = s.charCodeAt(i);
          if (ch === 10 || ch === 13) {
            field = '';
            state = 'field';
            i++;
            continue;
          }
          // Printable ASCII (33..126) is always non-whitespace; jump straight to next line!
          if (ch > 32 && ch < 127) {
            found = true;
            i++;
            continue;
          }
          // Common ASCII whitespace: space (32), tab (9), VT (11), FF (12)
          if (ch === 32 || ch === 9 || ch === 11 || ch === 12) {
            i++;
            continue;
          }
          // Control chars < 32 (other than \t,\n,\v,\f,\r) and DEL (127) are non-whitespace in /\s/u
          if (ch < 128) {
            found = true;
            i++;
            continue;
          }
          // Non-ASCII Unicode: exact /\s/u check handling surrogate pairs
          const cp = s.codePointAt(i);
          const step = cp > 0xffff ? 2 : 1;
          if (!/\s/u.test(s.slice(i, i + step))) {
            found = true;
          }
          i += step;
          continue;
        }

        if (state === 'other') {
          stats.fastSkips++;
          const br = nextLineBreak(s, i);
          if (br === -1) break;
          field = '';
          state = 'field';
          i = br + 1;
          continue;
        }

        // state === 'field'
        const ch = s.charCodeAt(i);
        if (ch === 10 || ch === 13) {
          field = '';
          i++;
          continue;
        }
        // Handle surrogate pairs faithfully just like `for (let o of s)`
        const step = ch >= 0xd800 && ch <= 0xdbff && i + 1 < len && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
        field += step === 1 ? s[i] : s.slice(i, i + 2);
        if ('data:'.startsWith(field)) {
          if (field === 'data:') state = 'data';
        } else {
          state = 'other';
        }
        i += step;
      }

      if (found) stats.hits++;
      return found;
    };
  }

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    stats.active = false;
    if (publishGlobal && globalThis.__vfSseFastScan === api) {
      delete globalThis.__vfSseFastScan;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    wrappedOJs,
    origOJs,
    uninstall,
  };
  if (publishGlobal) globalThis.__vfSseFastScan = api;
  return api;
}

module.exports = { createFastSseScan, VERSION };
