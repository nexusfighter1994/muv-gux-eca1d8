'use strict';
// Live zero-restart SSE micro-chunk coalescer & direct Node HTTP/HTTPS SSE transport (H10 v2).
//
// Root cause (2026-11-28 / 2026-11-29):
// 1. Upstream SSE providers (Surplus deepseek-v4.1-flash-1017, cli-proxy, etc.) emit tiny
//    ~200-255 byte SSE chunks (>13,000 chunks/sec across 200-300 concurrent LLM streams).
// 2. H10 v1 sat DOWNSTREAM of undici globalThis.fetch(), so every one of those 13,000 chunks/sec
//    still traversed undici's Web ReadableByteStream (fetchParams.controller.resume ->
//    readableByteStreamControllerEnqueue -> pull -> 6-8 Promises + AsyncLocalStorage promiseInitHook),
//    burning ~65% of non-GC CPU in processTicksAndRejections microtasks.
// 3. Worse, undici fetch() retains the encoded 0.5-1.5 MB JSON POST request body Uint8Array inside
//    FetchParams for the entire 45-90 s lifetime of each streaming response (237 streams x ~1 MB =
//    ~250-465 MB pinned ArrayBuffers -> crosses V8's 192 MiB kExternalAllocationSoftLimit ->
//    2.4 s stop-the-world flags=40 ALL_EXTERNAL_MEMORY Major GCs every 3 s -> event loop drops to
//    0.6 ticks/s -> Linux libuv SINGLE_ACCEPT :8000 Recv-Q fills to 512 -> website unreachable +
//    Home PC workers starved).
//
// Fix (vf-sse-coalesce-v2, 100% reversible via uninstall()):
// 1. Direct detached node:http / node:https transport for SSE requests (Accept: text/event-stream,
//    redirect manual/default, string/Buffer/empty body):
//    - Runs outside vidforge.job-work AsyncLocalStorage (zero promiseInitHook per chunk).
//    - Writes the request body to the socket and immediately releases the body reference (0 MB
//      retained request ArrayBuffers across the 45-90 s stream lifetime).
//    - Coalesces raw IncomingMessage 'data' Buffers in a plain event listener (zero undici
//      ReadableByteStream, zero Promises per raw TCP chunk) with flushMs=100ms / maxBytes=32KiB,
//      full pause/resume backpressure, transparent gzip/deflate/br decompression, SSRF private-IP
//      guard parity on public https hosts, and full Web Response + AbortSignal parity.
// 2. Keeps v1 createCoalescingStream / wrapResponseWithCoalescedBody fallback for any non-direct
//    fetch (e.g. custom mock targets or non-Accept SSE responses).

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');

const VERSION = 'vf-sse-coalesce-v2';
const DEFAULT_FLUSH_MS = 100;
const DEFAULT_MAX_BYTES = 32768;
const JOB_WORK_SYMBOL = Symbol.for('vidforge.job-work');

const SKIP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'transfer-encoding',
]);

function runDetached(fn) {
  const ctx = globalThis[JOB_WORK_SYMBOL]?.context;
  if (ctx && typeof ctx.exit === 'function' && ctx.getStore?.() !== undefined) {
    return ctx.exit(fn);
  }
  return fn();
}

function isBlockedPrivateIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw.startsWith('::ffff:')) {
    return isBlockedPrivateIp(raw.slice(7));
  }
  if (net.isIPv4(raw)) {
    const parts = raw.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(raw)) {
    if (raw === '::' || raw === '::1') return true;
    if (raw.startsWith('fc') || raw.startsWith('fd')) return true;
    if (raw.startsWith('fe8') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')) return true;
    if (raw.startsWith('ff') || raw.startsWith('2001:db8:')) return true;
    return false;
  }
  return true;
}

function ssrfSafeLookup(hostname, options, callback) {
  const opts = typeof options === 'object' && options !== null
    ? { ...options, all: true, verbatim: true }
    : { all: true, verbatim: true };
  const cb = typeof options === 'function' ? options : callback;
  dns.lookup(hostname, opts, (err, addresses) => {
    if (err) return cb(err);
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return cb(new Error('Outbound destination could not be resolved'));
    }
    for (let i = 0; i < addresses.length; i++) {
      if (isBlockedPrivateIp(addresses[i].address)) {
        return cb(new Error('Outbound destination resolved to a blocked network'));
      }
    }
    if (options && typeof options === 'object' && options.all) {
      return cb(null, addresses);
    }
    return cb(null, addresses[0].address, addresses[0].family);
  });
}

function makeAbortError(signal) {
  if (signal && signal.reason !== undefined) {
    if (signal.reason instanceof Error) {
      if (signal.reason.name !== 'AbortError') {
        // Preserve caller's error if it already has a custom name; otherwise normalize.
      }
      return signal.reason;
    }
    const err = new Error(String(signal.reason));
    err.name = 'AbortError';
    return err;
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function readHeader(headers, targetLower) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(targetLower) || '');
  }
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      const pair = headers[i];
      if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === targetLower) {
        return String(pair[1] || '');
      }
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === targetLower) return String(headers[k] || '');
    }
  }
  return '';
}

function getRequestAccept(input, init) {
  const fromInit = readHeader(init?.headers, 'accept');
  if (fromInit) return fromInit;
  if (input && typeof input === 'object' && input.headers) {
    return readHeader(input.headers, 'accept');
  }
  return '';
}

function isSseResponse(input, init, res) {
  if (!res || !res.ok || !res.body || typeof res.body.getReader !== 'function') return false;
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) return true;
  if (/^(image|video|audio|application\/octet-stream)/i.test(ct)) return false;
  const accept = getRequestAccept(input, init).toLowerCase();
  return accept.includes('text/event-stream') && (!ct || ct.startsWith('text/'));
}

function normalizeRequestHeaders(input, init) {
  const out = Object.create(null);
  const addSource = (src) => {
    if (!src) return;
    if (typeof src.forEach === 'function') {
      src.forEach((val, key) => {
        const lower = String(key).toLowerCase();
        if (!SKIP_REQ_HEADERS.has(lower)) out[lower] = String(val);
      });
    } else if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) {
        const pair = src[i];
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const lower = String(pair[0]).toLowerCase();
        if (!SKIP_REQ_HEADERS.has(lower)) out[lower] = String(pair[1]);
      }
    } else if (typeof src === 'object') {
      for (const k of Object.keys(src)) {
        const lower = k.toLowerCase();
        if (src[k] === undefined || SKIP_REQ_HEADERS.has(lower)) continue;
        out[lower] = String(src[k]);
      }
    }
  };
  if (input && typeof input === 'object' && input.headers) addSource(input.headers);
  if (init && init.headers) addSource(init.headers);
  return out;
}

function extractDirectSseMeta(input, init) {
  const accept = getRequestAccept(input, init).toLowerCase();
  if (!accept.includes('text/event-stream')) return null;

  let urlStr = null;
  let method = 'GET';
  let body = undefined;
  let signal = undefined;
  let redirect = undefined;

  if (typeof input === 'string') {
    urlStr = input;
  } else if (input instanceof URL) {
    urlStr = input.href;
  } else if (input && typeof input === 'object' && typeof input.url === 'string') {
    if (input.body != null) return null; // Request with stream body -> passthrough
    urlStr = input.url;
    method = input.method || 'GET';
    signal = input.signal;
    redirect = input.redirect;
  } else {
    return null;
  }

  if (init && typeof init === 'object') {
    if (init.method !== undefined) method = init.method;
    if (init.body !== undefined) body = init.body;
    if (init.signal !== undefined) signal = init.signal;
    if (init.redirect !== undefined) redirect = init.redirect;
  }

  method = String(method || 'GET').toUpperCase();
  if (method !== 'POST' && method !== 'GET') return null;
  if (redirect && redirect !== 'manual') return null;
  if (
    body !== undefined &&
    body !== null &&
    typeof body !== 'string' &&
    !(body instanceof Uint8Array) &&
    !Buffer.isBuffer(body)
  ) {
    return null;
  }

  let url;
  try {
    url = new URL(urlStr);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;

  const headers = normalizeRequestHeaders(input, init);
  if (!headers['accept-encoding']) {
    headers['accept-encoding'] = 'identity';
  }
  return { url, method, headers, body, signal };
}

function createDirectAgents() {
  return {
    httpsPublic: new https.Agent({
      keepAlive: true,
      maxSockets: 512,
      maxFreeSockets: 32,
      keepAliveMsecs: 30000,
      lookup: ssrfSafeLookup,
    }),
    httpsDirect: new https.Agent({
      keepAlive: true,
      maxSockets: 128,
      maxFreeSockets: 16,
      keepAliveMsecs: 30000,
    }),
    httpDirect: new http.Agent({
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 16,
      keepAliveMsecs: 30000,
    }),
  };
}

function buildWebHeaders(rawHeaders, fallbackHeaders) {
  const h = new Headers();
  if (Array.isArray(rawHeaders) && rawHeaders.length >= 2) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
      try {
        h.append(rawHeaders[i], rawHeaders[i + 1]);
      } catch {}
    }
    return h;
  }
  if (fallbackHeaders && typeof fallbackHeaders === 'object') {
    for (const [k, v] of Object.entries(fallbackHeaders)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          try { h.append(k, String(item)); } catch {}
        }
      } else {
        try { h.append(k, String(v)); } catch {}
      }
    }
  }
  return h;
}

function directSseFetch(meta, {
  flushMs = DEFAULT_FLUSH_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  stats = null,
  agents = null,
}) {
  const { url, method, headers, signal } = meta;
  let body = meta.body;
  // Drop reference on meta immediately so GC can collect large JSON request strings right after write.
  meta.body = null;

  if (signal && signal.aborted) {
    body = null;
    return Promise.reject(makeAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    runDetached(() => {
      const isHttps = url.protocol === 'https:';
      const mod = isHttps ? https : http;
      const hostClean = url.hostname.replace(/^\[|\]$/g, '');
      const isLiteralIp = net.isIP(hostClean) !== 0;

      let agent;
      if (agents) {
        if (isHttps) {
          agent = isLiteralIp && isBlockedPrivateIp(hostClean)
            ? agents.httpsDirect
            : agents.httpsPublic;
        } else {
          agent = agents.httpDirect;
        }
      }

      const reqHeaders = { ...headers };
      if (body !== undefined && body !== null && reqHeaders['content-length'] === undefined) {
        const byteLen = typeof body === 'string'
          ? Buffer.byteLength(body, 'utf8')
          : body.byteLength;
        reqHeaders['content-length'] = String(byteLen);
      }

      let settled = false;
      let req = null;
      let onAbortBeforeResp = null;

      const cleanupPreAbort = () => {
        if (signal && onAbortBeforeResp) {
          try { signal.removeEventListener('abort', onAbortBeforeResp); } catch {}
          onAbortBeforeResp = null;
        }
      };

      const failPre = (err) => {
        if (settled) return;
        settled = true;
        cleanupPreAbort();
        if (stats) stats.directErrors++;
        reject(err);
      };

      try {
        req = mod.request({
          protocol: url.protocol,
          hostname: hostClean,
          port: url.port ? Number.parseInt(url.port, 10) : (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method,
          headers: reqHeaders,
          agent,
        });
      } catch (err) {
        body = null;
        failPre(err);
        return;
      }

      onAbortBeforeResp = () => {
        const err = makeAbortError(signal);
        try { req.destroy(err); } catch {}
        failPre(err);
      };
      if (signal) {
        if (signal.aborted) {
          body = null;
          onAbortBeforeResp();
          return;
        }
        signal.addEventListener('abort', onAbortBeforeResp, { once: true });
      }

      req.on('error', (err) => {
        if (settled) return;
        if (signal && signal.aborted) {
          failPre(makeAbortError(signal));
        } else {
          failPre(new TypeError('fetch failed', { cause: err }));
        }
      });

      req.on('response', (res) => {
        if (settled) {
          try { res.destroy(); } catch {}
          return;
        }
        settled = true;
        cleanupPreAbort();

        const status = res.statusCode || 200;
        const statusText = res.statusMessage || '';
        const webHeaders = buildWebHeaders(res.rawHeaders, res.headers);
        const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;

        if (nullBodyStatus) {
          res.resume();
          if (stats) stats.directRequests++;
          try {
            const response = new Response(null, { status, statusText, headers: webHeaders });
            resolve(response);
          } catch (err) {
            reject(err);
          }
          return;
        }

        // Transparently decompress if server sent compressed response despite accept-encoding: identity.
        const ce = String(res.headers['content-encoding'] || '').trim().toLowerCase();
        let source = res;
        let decompressor = null;
        if (ce === 'gzip' || ce === 'x-gzip') {
          decompressor = zlib.createGunzip();
          source = res.pipe(decompressor);
          webHeaders.delete('content-encoding');
          webHeaders.delete('content-length');
        } else if (ce === 'deflate') {
          decompressor = zlib.createInflate();
          source = res.pipe(decompressor);
          webHeaders.delete('content-encoding');
          webHeaders.delete('content-length');
        } else if (ce === 'br') {
          decompressor = zlib.createBrotliDecompress();
          source = res.pipe(decompressor);
          webHeaders.delete('content-encoding');
          webHeaders.delete('content-length');
        }

        let chunks = [];
        let buffered = 0;
        let timer = null;
        let closed = false;
        let canceled = false;
        let streamController = null;
        let onAbortDuringStream = null;
        let countedActive = false;

        const clearTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };

        const cleanupStreamAbort = () => {
          if (signal && onAbortDuringStream) {
            try { signal.removeEventListener('abort', onAbortDuringStream); } catch {}
            onAbortDuringStream = null;
          }
        };

        const markDone = (kind) => {
          if (closed) return false;
          closed = true;
          clearTimer();
          cleanupStreamAbort();
          if (stats) {
            if (countedActive) {
              stats.activeStreams = Math.max(0, stats.activeStreams - 1);
              countedActive = false;
            }
            if (kind === 'close') stats.streamsClosed++;
            else if (kind === 'cancel') stats.streamsCanceled++;
            else if (kind === 'error') stats.streamErrors++;
          }
          return true;
        };

        const flush = () => {
          clearTimer();
          if (buffered === 0 || closed || canceled || !streamController) return;
          const out = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
          chunks = [];
          buffered = 0;
          if (stats) {
            stats.outChunks++;
            stats.outBytes += out.byteLength;
          }
          try {
            streamController.enqueue(out);
          } catch {}
        };

        const destroyUpstream = (err) => {
          try { if (decompressor) decompressor.destroy(); } catch {}
          try { res.destroy(err); } catch {}
          try { req.destroy(err); } catch {}
        };

        const stream = new ReadableStream({
          start(controller) {
            streamController = controller;
            if (stats) {
              stats.directRequests++;
              stats.responsesWrapped++;
              stats.streamsWrapped++;
              stats.activeStreams++;
              countedActive = true;
            }

            const onError = (err) => {
              if (closed || canceled) return;
              chunks = [];
              buffered = 0;
              markDone('error');
              const finalErr = signal && signal.aborted ? makeAbortError(signal) : err;
              destroyUpstream();
              try { controller.error(finalErr); } catch {}
            };

            onAbortDuringStream = () => {
              if (closed || canceled) return;
              onError(makeAbortError(signal));
            };
            if (signal) {
              if (signal.aborted) {
                onAbortDuringStream();
                return;
              }
              signal.addEventListener('abort', onAbortDuringStream, { once: true });
            }

            source.on('data', (chunk) => {
              if (closed || canceled || !chunk || chunk.byteLength === 0) return;
              if (stats) {
                stats.inChunks++;
                stats.inBytes += chunk.byteLength;
              }
              chunks.push(chunk);
              buffered += chunk.byteLength;
              if (buffered >= maxBytes) {
                if (controller.desiredSize === null || controller.desiredSize > 0) {
                  flush();
                } else {
                  clearTimer();
                  try { source.pause(); } catch {}
                }
              } else if (timer === null) {
                timer = runDetached(() => setTimeout(() => {
                  timer = null;
                  flush();
                }, flushMs));
              }
            });

            source.on('end', () => {
              if (closed || canceled) return;
              flush();
              markDone('close');
              try { controller.close(); } catch {}
            });

            source.on('error', onError);
            if (decompressor) {
              res.on('error', onError);
            }
            req.on('error', onError);
            res.on('aborted', () => {
              if (!closed && !canceled) {
                onError(new Error('Upstream SSE connection aborted'));
              }
            });
            res.on('close', () => {
              if (!closed && !canceled && !res.complete) {
                onError(new Error('Upstream SSE connection closed prematurely'));
              }
            });
          },
          pull() {
            if (closed || canceled) return;
            if (buffered >= maxBytes) {
              flush();
            }
            if (typeof source.isPaused === 'function' && source.isPaused()) {
              try { source.resume(); } catch {}
            }
          },
          cancel() {
            if (closed || canceled) return;
            canceled = true;
            chunks = [];
            buffered = 0;
            markDone('cancel');
            destroyUpstream();
          },
        });

        try {
          const response = new Response(stream, { status, statusText, headers: webHeaders });
          resolve(response);
        } catch (err) {
          markDone('error');
          destroyUpstream();
          reject(err);
        }
      });

      // Write body directly to socket and immediately release our reference so GC frees it right away.
      if (body !== undefined && body !== null) {
        const toSend = body;
        body = null;
        req.end(toSend);
      } else {
        req.end();
      }
    });
  });
}

function createCoalescingStream(sourceBody, {
  flushMs = DEFAULT_FLUSH_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  stats = null,
} = {}) {
  let reader = null;
  let chunks = [];
  let buffered = 0;
  let timer = null;
  let pumping = false;
  let closed = false;
  let canceled = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (controller) => {
    clearTimer();
    if (buffered === 0 || closed || canceled) return;
    const out = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
    chunks = [];
    buffered = 0;
    if (stats) {
      stats.outChunks++;
      stats.outBytes += out.byteLength;
    }
    controller.enqueue(out);
  };

  const pump = async (controller) => {
    if (pumping || closed || canceled) return;
    pumping = true;
    try {
      while (!closed && !canceled) {
        if (controller.desiredSize !== null && controller.desiredSize <= 0 && buffered >= maxBytes) {
          break;
        }
        const { done, value } = await reader.read();
        if (closed || canceled) break;
        if (done) {
          flush(controller);
          closed = true;
          try { reader.releaseLock(); } catch {}
          if (stats) {
            stats.activeStreams = Math.max(0, stats.activeStreams - 1);
            stats.streamsClosed++;
          }
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
          if (stats) {
            stats.inChunks++;
            stats.inBytes += u8.byteLength;
          }
          chunks.push(u8);
          buffered += u8.byteLength;
          if (buffered >= maxBytes) {
            if (controller.desiredSize === null || controller.desiredSize > 0) {
              flush(controller);
            } else {
              clearTimer();
              break;
            }
          } else if (timer === null) {
            timer = runDetached(() => setTimeout(() => {
              timer = null;
              try { flush(controller); } catch {}
            }, flushMs));
          }
        }
      }
    } catch (err) {
      clearTimer();
      chunks = [];
      buffered = 0;
      if (!closed && !canceled) {
        closed = true;
        if (stats) {
          stats.activeStreams = Math.max(0, stats.activeStreams - 1);
          stats.streamErrors++;
        }
        try { reader?.releaseLock?.(); } catch {}
        try { controller.error(err); } catch {}
      }
    } finally {
      pumping = false;
    }
  };

  return new ReadableStream({
    pull(controller) {
      if (closed || canceled) return;
      if (!reader) {
        reader = sourceBody.getReader();
        if (stats) {
          stats.streamsWrapped++;
          stats.activeStreams++;
        }
      }
      if (buffered >= maxBytes) {
        flush(controller);
      }
      pump(controller);
    },
    cancel(reason) {
      const wasActive = Boolean(reader) && !closed && !canceled;
      canceled = true;
      closed = true;
      clearTimer();
      chunks = [];
      buffered = 0;
      if (stats) {
        if (wasActive) stats.activeStreams = Math.max(0, stats.activeStreams - 1);
        stats.streamsCanceled++;
      }
      const target = reader || sourceBody;
      return Promise.resolve(target?.cancel?.(reason)).catch(() => {});
    },
  });
}

function wrapResponseWithCoalescedBody(res, opts) {
  const coalesced = createCoalescingStream(res.body, opts);
  return new Proxy(res, {
    get(target, prop) {
      if (prop === 'body') return coalesced;
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

function install({
  target = globalThis,
  flushMs = DEFAULT_FLUSH_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  directTransport = undefined,
} = {}) {
  if (target === globalThis && globalThis.__vfSseCoalesce?.active) {
    return globalThis.__vfSseCoalesce;
  }
  const origFetch = target.fetch;
  if (typeof origFetch !== 'function') {
    throw new TypeError('vf-sse-coalesce install requires globalThis.fetch');
  }

  const useDirect = directTransport !== undefined
    ? Boolean(directTransport)
    : (target === globalThis && process.env.VF_SSE_DIRECT !== '0');
  const agents = useDirect ? createDirectAgents() : null;

  let active = true;
  const stats = {
    version: VERSION,
    flushMs,
    maxBytes,
    directTransport: useDirect,
    installedAt: new Date().toISOString(),
    passThrough: 0,
    directRequests: 0,
    directErrors: 0,
    responsesWrapped: 0,
    streamsWrapped: 0,
    activeStreams: 0,
    streamsClosed: 0,
    streamsCanceled: 0,
    streamErrors: 0,
    inChunks: 0,
    outChunks: 0,
    inBytes: 0,
    outBytes: 0,
  };

  async function vfSseCoalesceFetch(input, init) {
    if (active && useDirect) {
      const meta = extractDirectSseMeta(input, init);
      if (meta) {
        return directSseFetch(meta, { flushMs, maxBytes, stats, agents });
      }
    }
    const res = await origFetch.call(this, input, init);
    if (!active) return res;
    try {
      if (isSseResponse(input, init, res)) {
        stats.responsesWrapped++;
        return wrapResponseWithCoalescedBody(res, { flushMs, maxBytes, stats });
      }
    } catch {
      // Never break a fetch response; fall back to raw response.
    }
    stats.passThrough++;
    return res;
  }

  target.fetch = vfSseCoalesceFetch;

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    if (target.fetch === vfSseCoalesceFetch) {
      target.fetch = origFetch;
    }
    if (agents) {
      try { agents.httpsPublic.destroy(); } catch {}
      try { agents.httpsDirect.destroy(); } catch {}
      try { agents.httpDirect.destroy(); } catch {}
    }
    if (target === globalThis && globalThis.__vfSseCoalesce === api) {
      delete globalThis.__vfSseCoalesce;
    }
    return true;
  }

  const api = { active: true, stats, uninstall };
  if (target === globalThis) globalThis.__vfSseCoalesce = api;
  return api;
}

module.exports = {
  install,
  createCoalescingStream,
  wrapResponseWithCoalescedBody,
  isSseResponse,
  extractDirectSseMeta,
  isBlockedPrivateIp,
  DEFAULT_FLUSH_MS,
  DEFAULT_MAX_BYTES,
  VERSION,
};
