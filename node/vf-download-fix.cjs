'use strict';
// Live zero-restart fast downloader & large-media stream HWM accelerator (vf-download-fix-v1).
//
// Companion to vf-upload-fix.cjs (H16).
//
// Root cause (2026-11-29):
// 1. audioPipeline (normalizeAudio, silenceRemove, trim, trimBatch) downloads 331 MB - 1.13 GB
//    voiceover-normalized.wav / trim-batch-*.mp3 files from local fflow (127.0.0.1:8091) via
//    Ir() -> globalThis.fetch -> Readable.fromWeb(res.body) -> Transform (16 KiB HWM) ->
//    fs.createWriteStream(tmp.download) (16 KiB HWM). Every 64 KiB chunk hits WriteStream
//    backpressure and pauses the loopback socket until the next event-loop turn (~17,600 turns
//    per 1.13 GB WAV = 22-46+ minutes per download at 43 KB/s - 1 MB/s!).
// 2. kYa() hashes 485 MB - 1.13 GB voiceover-normalized.wav before the transcribe checkpoint
//    using fs.createReadStream(path) with default 64 KiB HWM (~8,000-17,600 event-loop turns
//    = 11-15.5 minutes per file).
//
// Fix (100% reversible via uninstall(), zero core index.mjs edits, zero auth/license bypass):
// 1. For local loopback fflow GET /v1/download/(outputs|inputs)/... and /v1/jobs/{id}/download
//    (without Range header), fetch via node:http with ALL original headers (including
//    Authorization) verbatim, coalescing incoming bytes into 4 MiB chunks inside a backpressured
//    Web ReadableStream (64x fewer WebStream/Transform/WriteStream round-trips).
// 2. Boost default highWaterMark to 4 MiB on fs.createWriteStream(*.download) and
//    fs.createReadStream(*.wav|mp3|mp4|flac|ogg|m4a|mkv|mov|webm) whenever the caller did not
//    specify highWaterMark.

const fs = require('node:fs');
const http = require('node:http');

const VERSION = 'vf-download-fix-v1.1';
const DEFAULT_CHUNK_BYTES = 512 * 1024; // 512 KiB coalesced stream chunks (8x faster than 64 KiB, 8x less external-memory GC pressure than 4 MiB)
const DEFAULT_FS_HWM_BYTES = 256 * 1024; // 256 KiB read/write stream HWM (16x faster than 16 KiB without tripping V8 ALL_EXTERNAL_MEMORY GC on small JPG downloads)
const MEDIA_EXT_RE = /\.(wav|mp3|mp4|flac|ogg|m4a|mkv|mov|webm)$/i;
const DOWNLOAD_PATH_RE = /^\/v1\/(?:download\/(?:outputs|inputs)\/.+|jobs\/[^/]+\/download)$/;

const SKIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
]);

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function getAllowedFflowPorts(env = process.env) {
  const ports = new Set([8091]);
  const envPort = Number.parseInt(String(env.VIDFORGE_FFLOW_PORT || ''), 10);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) {
    ports.add(envPort);
  }
  const envBase = String(env.VIDFORGE_FFLOW_BASE_URL || '').trim();
  if (envBase) {
    try {
      const u = new URL(envBase);
      if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) {
        const p = u.port ? Number.parseInt(u.port, 10) : 80;
        if (Number.isInteger(p) && p > 0) ports.add(p);
      }
    } catch {}
  }
  return ports;
}

function makeAbortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function extractRequestMeta(input, init) {
  let urlStr = null;
  let method = null;
  let headers = undefined;
  let signal = undefined;

  if (typeof input === 'string') {
    urlStr = input;
  } else if (input instanceof URL) {
    urlStr = input.href;
  } else if (input && typeof input === 'object' && typeof input.url === 'string') {
    urlStr = input.url;
    method = input.method || null;
    headers = input.headers;
    signal = input.signal;
  }

  if (init && typeof init === 'object') {
    if (init.method !== undefined) method = init.method;
    if (init.headers !== undefined) headers = init.headers;
    if (init.signal !== undefined) signal = init.signal;
  }

  return {
    urlStr,
    method: String(method || 'GET').toUpperCase(),
    headers,
    signal,
  };
}

function matchLocalFflowDownloadUrl(urlStr, allowedPorts) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  if (!urlStr.includes('/download')) return null;
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:') return null;
  if (!isLoopbackHost(u.hostname)) return null;
  const port = u.port ? Number.parseInt(u.port, 10) : 80;
  if (!allowedPorts.has(port)) return null;
  if (!DOWNLOAD_PATH_RE.test(u.pathname)) return null;
  return u;
}

function copyRequestHeaders(headersInput) {
  const out = {};
  if (!headersInput) return out;
  const add = (k, v) => {
    const key = String(k || '').toLowerCase().trim();
    if (!key || SKIP_REQUEST_HEADERS.has(key)) return;
    if (v === undefined || v === null) return;
    out[key] = String(v);
  };
  if (typeof headersInput.forEach === 'function' && typeof headersInput.get === 'function') {
    headersInput.forEach((v, k) => add(k, v));
  } else if (Array.isArray(headersInput)) {
    for (let i = 0; i < headersInput.length; i++) {
      const pair = headersInput[i];
      if (Array.isArray(pair) && pair.length >= 2) add(pair[0], pair[1]);
    }
  } else if (typeof headersInput === 'object') {
    for (const k of Object.keys(headersInput)) add(k, headersInput[k]);
  }
  return out;
}

function buildWebHeaders(res) {
  const headers = new Headers();
  const raw = res.rawHeaders;
  if (Array.isArray(raw) && raw.length > 0) {
    for (let i = 0; i < raw.length; i += 2) {
      try {
        headers.append(raw[i], raw[i + 1]);
      } catch {}
    }
  } else if (res.headers) {
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          try { headers.append(k, String(item)); } catch {}
        }
      } else if (v !== undefined) {
        try { headers.append(k, String(v)); } catch {}
      }
    }
  }
  return headers;
}

function fetchCoalescedHttp({ url, headers, signal, chunkBytes, onComplete }) {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));

  return new Promise((resolve, reject) => {
    let headersSettled = false;
    let streamDone = false;
    let req = null;
    let resRef = null;
    let streamCtrl = null;
    let pendingBufs = [];
    let pendingLen = 0;
    let totalBytes = 0;
    const t0 = Date.now();

    const detachAbort = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const failStream = (err) => {
      if (streamDone) return;
      streamDone = true;
      detachAbort();
      pendingBufs = [];
      pendingLen = 0;
      if (streamCtrl) {
        try { streamCtrl.error(err); } catch {}
      }
      if (resRef && !resRef.destroyed) {
        try { resRef.destroy(); } catch {}
      }
      if (req && !req.destroyed) {
        try { req.destroy(); } catch {}
      }
      if (onComplete) onComplete({ ok: false, bytes: totalBytes, elapsedMs: Date.now() - t0, err });
    };

    const onAbort = () => {
      const err = makeAbortError(signal);
      if (!headersSettled) {
        headersSettled = true;
        detachAbort();
        if (req && !req.destroyed) {
          try { req.destroy(); } catch {}
        }
        reject(err);
      } else {
        failStream(err);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number.parseInt(url.port, 10) : 80,
        path: url.pathname + url.search,
        method: 'GET',
        headers,
        agent: false,
      },
      (res) => {
        resRef = res;
        if (headersSettled) {
          res.destroy();
          return;
        }
        const status = res.statusCode || 500;
        const statusText = res.statusMessage || '';

        // Redirects (e.g. MinIO 307): signal caller to use standard fetch redirect handling.
        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && res.headers.location) {
          headersSettled = true;
          detachAbort();
          res.resume();
          resolve({ redirectFallback: true });
          return;
        }

        const webHeaders = buildWebHeaders(res);
        if (status === 204 || status === 205 || status === 304) {
          headersSettled = true;
          streamDone = true;
          detachAbort();
          res.resume();
          if (onComplete) onComplete({ ok: true, status, bytes: 0, elapsedMs: Date.now() - t0 });
          resolve({ response: new Response(null, { status, statusText, headers: webHeaders }) });
          return;
        }

        const flush = () => {
          if (pendingLen === 0 || !streamCtrl || streamDone) return;
          const out = pendingBufs.length === 1 ? pendingBufs[0] : Buffer.concat(pendingBufs, pendingLen);
          pendingBufs = [];
          pendingLen = 0;
          streamCtrl.enqueue(out);
        };

        const stream = new ReadableStream(
          {
            start(controller) {
              streamCtrl = controller;
            },
            pull() {
              if (!streamDone && res.isPaused()) {
                res.resume();
              }
            },
            cancel() {
              if (!streamDone) {
                streamDone = true;
                detachAbort();
                pendingBufs = [];
                pendingLen = 0;
                if (!res.destroyed) res.destroy();
                if (req && !req.destroyed) req.destroy();
              }
            },
          },
          { highWaterMark: 2 }
        );

        res.on('data', (chunk) => {
          if (streamDone) return;
          totalBytes += chunk.length;
          pendingBufs.push(chunk);
          pendingLen += chunk.length;
          if (pendingLen >= chunkBytes) {
            flush();
            if (streamCtrl && streamCtrl.desiredSize !== null && streamCtrl.desiredSize <= 0) {
              res.pause();
            }
          }
        });

        res.on('end', () => {
          if (streamDone) return;
          if (!res.complete) {
            const err = Object.assign(new Error('Download stream ended before completion'), {
              code: 'ECONNRESET',
            });
            failStream(err);
            return;
          }
          flush();
          streamDone = true;
          detachAbort();
          try { streamCtrl.close(); } catch {}
          if (onComplete) onComplete({ ok: true, status, bytes: totalBytes, elapsedMs: Date.now() - t0 });
        });

        res.on('error', (err) => {
          failStream(err);
        });

        res.on('close', () => {
          if (!streamDone) {
            const err = Object.assign(new Error('Download connection closed prematurely'), {
              code: 'ECONNRESET',
            });
            failStream(err);
          }
        });

        headersSettled = true;
        resolve({ response: new Response(stream, { status, statusText, headers: webHeaders }) });
      }
    );

    req.on('error', (err) => {
      if (!headersSettled) {
        headersSettled = true;
        detachAbort();
        if (signal?.aborted) return reject(makeAbortError(signal));
        reject(new TypeError('fetch failed', { cause: err }));
      } else {
        failStream(err);
      }
    });

    req.end();
  });
}

function install({
  target = globalThis,
  fsModule = fs,
  allowedPorts = null,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  fsHwmBytes = DEFAULT_FS_HWM_BYTES,
  env = process.env,
} = {}) {
  if (target === globalThis && globalThis.__vfDownloadFix?.active) {
    return globalThis.__vfDownloadFix;
  }

  const origFetch = target.fetch;
  if (typeof origFetch !== 'function') {
    throw new Error('vf-download-fix: target.fetch is not a function');
  }

  const ports = allowedPorts instanceof Set ? allowedPorts : getAllowedFflowPorts(env);
  let active = true;

  const stats = {
    version: VERSION,
    installedAt: new Date().toISOString(),
    chunkBytes,
    fsHwmBytes,
    allowedPorts: [...ports],
    passThrough: 0,
    fastDownloads: 0,
    fastCompleted: 0,
    fastErrors: 0,
    fastBytes: 0,
    redirectFallbacks: 0,
    writeStreamBoosted: 0,
    readStreamBoosted: 0,
    lastDownload: null,
  };

  // 1. Boost fs.createWriteStream(*.download) and fs.createReadStream(media) HWM
  const origCreateWriteStream = fsModule.createWriteStream;
  let wrappedCreateWriteStream = null;
  if (typeof origCreateWriteStream === 'function') {
    wrappedCreateWriteStream = function vfFastCreateWriteStream(p, opts) {
      if (active && typeof p === 'string' && p.endsWith('.download')) {
        if (opts === undefined) {
          stats.writeStreamBoosted++;
          return origCreateWriteStream.call(this, p, { highWaterMark: fsHwmBytes });
        }
        if (typeof opts === 'object' && opts !== null && opts.highWaterMark === undefined) {
          stats.writeStreamBoosted++;
          return origCreateWriteStream.call(this, p, { ...opts, highWaterMark: fsHwmBytes });
        }
      }
      return origCreateWriteStream.apply(this, arguments);
    };
    fsModule.createWriteStream = wrappedCreateWriteStream;
  }

  const origCreateReadStream = fsModule.createReadStream;
  let wrappedCreateReadStream = null;
  if (typeof origCreateReadStream === 'function') {
    wrappedCreateReadStream = function vfFastCreateReadStream(p, opts) {
      if (active && typeof p === 'string' && MEDIA_EXT_RE.test(p)) {
        if (opts === undefined) {
          stats.readStreamBoosted++;
          return origCreateReadStream.call(this, p, { highWaterMark: fsHwmBytes });
        }
        if (typeof opts === 'object' && opts !== null && opts.highWaterMark === undefined) {
          stats.readStreamBoosted++;
          return origCreateReadStream.call(this, p, { ...opts, highWaterMark: fsHwmBytes });
        }
      }
      return origCreateReadStream.apply(this, arguments);
    };
    fsModule.createReadStream = wrappedCreateReadStream;
  }

  // 2. Layer thin GET fast-path on globalThis.fetch
  async function vfDownloadFixFetch(input, init) {
    if (!active) return origFetch.call(this, input, init);

    const meta = extractRequestMeta(input, init);
    if (meta.method !== 'GET' || !meta.urlStr) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    const parsedUrl = matchLocalFflowDownloadUrl(meta.urlStr, ports);
    if (!parsedUrl) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    const headers = copyRequestHeaders(meta.headers);
    if (headers.range) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    stats.fastDownloads++;
    const result = await fetchCoalescedHttp({
      url: parsedUrl,
      headers,
      signal: meta.signal,
      chunkBytes,
      onComplete: (info) => {
        if (info.ok) {
          stats.fastCompleted++;
          stats.fastBytes += info.bytes;
          stats.lastDownload = {
            at: new Date().toISOString(),
            path: parsedUrl.pathname,
            status: info.status,
            bytes: info.bytes,
            elapsedMs: info.elapsedMs,
            mbps: info.elapsedMs > 0 ? +(info.bytes / 1048576 / (info.elapsedMs / 1000)).toFixed(1) : null,
          };
        } else {
          stats.fastErrors++;
        }
      },
    });

    if (result.redirectFallback) {
      stats.redirectFallbacks++;
      return origFetch.call(this, input, init);
    }
    return result.response;
  }

  target.fetch = vfDownloadFixFetch;

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    if (target.fetch === vfDownloadFixFetch) {
      target.fetch = origFetch;
    }
    if (wrappedCreateWriteStream && fsModule.createWriteStream === wrappedCreateWriteStream) {
      fsModule.createWriteStream = origCreateWriteStream;
    }
    if (wrappedCreateReadStream && fsModule.createReadStream === wrappedCreateReadStream) {
      fsModule.createReadStream = origCreateReadStream;
    }
    if (target === globalThis && globalThis.__vfDownloadFix === api) {
      delete globalThis.__vfDownloadFix;
    }
    return true;
  }

  const api = {
    active: true,
    version: VERSION,
    stats,
    uninstall,
  };

  if (target === globalThis) {
    globalThis.__vfDownloadFix = api;
  }
  return api;
}

module.exports = {
  install,
  matchLocalFflowDownloadUrl,
  copyRequestHeaders,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_FS_HWM_BYTES,
  VERSION,
};
