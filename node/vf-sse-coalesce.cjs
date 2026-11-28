'use strict';
// Live zero-restart SSE micro-chunk coalescer for VidForge LLM streams (H10).
// Problem: upstream SSE providers (e.g. Surplus deepseek-v4.1-flash) emit HTTP chunks where
// every token arrives as 2 micro-chunks (JSON line + 1-byte "\n"), hitting >5,000 chunks/s
// across concurrent streams. Stock $O() runs Promise.race([x.read(), idleTimer, maxTimer, R])
// per chunk: >11,000 setTimeout/s, >160,000 Promises/s, and unbounded R.then() PromiseReaction
// retention in old_space -> 1.3-1.7s Major GC pauses -> 3-13.6s event-loop stalls -> container
// healthcheck timeout ("vf-unhealthy-surplus-storm").
// Fix: coalesce incoming SSE ReadableStream chunks for up to flushMs (50ms) or maxBytes (16 KiB)
// inside a thin globalThis.fetch wrapper. Preserves 100% byte-for-byte stream output, immediate
// flush on EOF, full backpressure, error/cancel propagation, and non-SSE zero-cost pass-through.

const DEFAULT_FLUSH_MS = 50;
const DEFAULT_MAX_BYTES = 16384;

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
              // Downstream queue already holds a batch; apply backpressure until pull().
              clearTimer();
              break;
            }
          } else if (timer === null) {
            timer = setTimeout(() => {
              timer = null;
              try { flush(controller); } catch {}
            }, flushMs);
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
} = {}) {
  if (target === globalThis && globalThis.__vfSseCoalesce?.active) {
    return globalThis.__vfSseCoalesce;
  }
  const origFetch = target.fetch;
  if (typeof origFetch !== 'function') {
    throw new TypeError('vf-sse-coalesce install requires globalThis.fetch');
  }

  let active = true;
  const stats = {
    version: 'vf-sse-coalesce-v1',
    flushMs,
    maxBytes,
    installedAt: new Date().toISOString(),
    passThrough: 0,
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
  DEFAULT_FLUSH_MS,
  DEFAULT_MAX_BYTES,
};
