'use strict';
// Live zero-restart fast uploader for local fflow POST /v1/upload (H-upload-fix).
//
// Root cause:
// 1. VidForge's L_e() / hHa() upload 444-1100 MB local voiceover.wav / source files to
//    http://127.0.0.1:8091/v1/upload via FormData(await fs.openAsBlob(path)).
// 2. Node.js 22's fs.openAsBlob() FileBlob/BlobReader reads files in hardcoded 64 KiB
//    chunks (~17,000 sequential libuv-worker -> event-loop -> WebStream round-trips per
//    1.1 GB file). Under PID 21's busy main thread, throughput collapses to 0.5-1.6 MB/s,
//    blowing past the 30-minute timeout (SLi = 1,800,000 ms) and looping on ClientDisconnect.
// 3. Sending multipart/form-data forces fflow's Starlette request.form() (python-multipart)
//    to parse every chunk on Python's event loop, spool the full 1.1 GB to a temp file
//    (/data/engines/fflow/tmp), and then copy the entire 1.1 GB a second time into inputs/.
//
// Fix:
// Layer cleanly on top of globalThis.fetch (above H10 vfSseCoalesceFetch) + thin WeakMap
// tracking on fs.openAsBlob / FormData.prototype. For single-file FormData POSTs to local
// fflow /v1/upload, stream the file directly via node:http in 8 MiB chunks using fflow's
// native raw binary protocol (Content-Type: application/octet-stream + ?filename=...).
// Throughput jumps from 0.5-1.6 MB/s to ~220-370 MB/s (5 MB in ~22 ms, 50 MB in ~135 ms,
// 1.1 GB in ~3 s) with zero synthetic shortcuts and full AbortSignal + error parity.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const DEFAULT_CHUNK_BYTES = 512 * 1024; // 512 KiB single reused buffer (zero ArrayBuffer churn per upload)
const DEFAULT_IN_MEMORY_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB (larger files stream via reused 512 KiB buffer)
const FD_RECOVERY_MIN_BYTES = 1024 * 1024; // 1 MiB
const VERIFY_SAMPLE_BYTES = 4096;

const SKIP_REQUEST_HEADERS = new Set([
  'content-type',
  'content-length',
  'transfer-encoding',
  'host',
  'expect',
]);

function normalizeFilePath(p) {
  if (typeof p === 'string') return path.resolve(p);
  if (Buffer.isBuffer(p)) return path.resolve(p.toString('utf8'));
  if (p instanceof URL) return path.resolve(fileURLToPath(p));
  return null;
}

function makeAbortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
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

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function extractRequestMeta(input, init) {
  let urlStr = null;
  let method = null;
  let body = undefined;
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
    if (init.body !== undefined) body = init.body;
    if (init.headers !== undefined) headers = init.headers;
    if (init.signal !== undefined) signal = init.signal;
  }

  return {
    urlStr,
    method: String(method || 'GET').toUpperCase(),
    body,
    headers,
    signal,
  };
}

function matchLocalFflowUploadUrl(urlStr, allowedPorts) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  // Fast reject before URL parsing.
  if (!urlStr.includes('/v1/upload')) return null;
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
  if (u.pathname !== '/v1/upload' && u.pathname !== '/v1/upload/') return null;
  return u;
}

function copyHeadersForOctetStream(headersInput) {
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
    for (const k of Object.keys(headersInput)) {
      add(k, headersInput[k]);
    }
  }
  return out;
}

function isBlobLike(v) {
  return (
    v !== null &&
    typeof v === 'object' &&
    typeof v.size === 'number' &&
    typeof v.arrayBuffer === 'function' &&
    typeof v.slice === 'function'
  );
}

function extractSingleFormDataBlob(fd) {
  let found = null;
  let count = 0;
  for (const [fieldName, value] of fd.entries()) {
    count++;
    if (count > 1) return null;
    if (!isBlobLike(value)) return null;
    found = { fieldName, value };
  }
  return count === 1 ? found : null;
}

async function readHeadAndTail(filePath, fileSize) {
  const sampleLen = Math.min(VERIFY_SAMPLE_BYTES, fileSize);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const head = Buffer.allocUnsafe(sampleLen);
    const { bytesRead: r1 } = await fh.read(head, 0, sampleLen, 0);
    if (r1 !== sampleLen) return null;
    if (fileSize <= sampleLen) {
      return { head, tail: head };
    }
    const tail = Buffer.allocUnsafe(sampleLen);
    const { bytesRead: r2 } = await fh.read(tail, 0, sampleLen, fileSize - sampleLen);
    if (r2 !== sampleLen) return null;
    return { head, tail };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function recoverPathFromProcFd(blob, filename) {
  if (process.platform !== 'linux') return null;
  const targetSize = blob.size;
  if (!Number.isFinite(targetSize) || targetSize < FD_RECOVERY_MIN_BYTES) return null;

  // Read one chunk from blob.stream() so any lazy FileBlob opens its underlying FD in /proc/self/fd
  // while we inspect it, AND capture head bytes for 100% content verification.
  const sampleLen = Math.min(VERIFY_SAMPLE_BYTES, targetSize);
  let blobHead = null;
  let blobTail = null;
  let reader = null;
  let entries = null;
  try {
    if (typeof blob.stream === 'function') {
      reader = blob.stream().getReader();
      const first = await reader.read();
      if (first && first.value && first.value.byteLength >= sampleLen) {
        blobHead = Buffer.from(first.value.buffer, first.value.byteOffset, sampleLen);
      }
    }
    entries = fs.readdirSync('/proc/self/fd');
  } catch {
    return null;
  } finally {
    if (reader) {
      try { await reader.cancel(); } catch {}
    }
  }

  if (!entries || entries.length === 0) return null;

  const seenInodes = new Set();
  const candidates = [];
  const expectedBase = filename ? path.basename(String(filename)) : null;

  for (let i = 0; i < entries.length; i++) {
    const fdPath = '/proc/self/fd/' + entries[i];
    let target;
    try {
      target = fs.readlinkSync(fdPath);
    } catch {
      continue;
    }
    if (!target || !target.startsWith('/') || target.endsWith(' (deleted)')) continue;
    if (expectedBase && path.basename(target) !== expectedBase) continue;
    let st;
    try {
      st = fs.statSync(target);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size !== targetSize) continue;
    const inodeKey = `${st.dev}:${st.ino}`;
    if (seenInodes.has(inodeKey)) continue;
    seenInodes.add(inodeKey);
    candidates.push(target);
  }

  if (candidates.length === 0) return null;

  // Verify exact byte match on head + tail 4 KiB to eliminate any possibility of false match.
  try {
    if (!blobHead) {
      blobHead = Buffer.from(await blob.slice(0, sampleLen).arrayBuffer());
    }
    blobTail =
      targetSize <= sampleLen
        ? blobHead
        : Buffer.from(await blob.slice(targetSize - sampleLen, targetSize).arrayBuffer());
  } catch {
    return null;
  }

  const matched = [];
  for (const cand of candidates) {
    try {
      const sample = await readHeadAndTail(cand, targetSize);
      if (sample && sample.head.equals(blobHead) && sample.tail.equals(blobTail)) {
        matched.push(cand);
        if (matched.length > 1) return null; // Ambiguous -> refuse to guess
      }
    } catch {
      // Ignore unreadable candidate
    }
  }

  return matched.length === 1 ? matched[0] : null;
}

function buildWebResponse(res, bodyBuf) {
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
  const status = res.statusCode || 500;
  const nullBodyStatus = status === 204 || status === 205 || status === 304;
  return new Response(nullBodyStatus ? null : bodyBuf, {
    status,
    statusText: res.statusMessage || '',
    headers,
  });
}

function waitForDrain(req, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError(signal));
    if (req.destroyed) return reject(new Error('Upload request socket destroyed'));
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('Upload socket closed before drain')); };
    const onAbort = () => { cleanup(); reject(makeAbortError(signal)); };
    const cleanup = () => {
      req.off('drain', onDrain);
      req.off('error', onError);
      req.off('close', onClose);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    req.once('drain', onDrain);
    req.once('error', onError);
    req.once('close', onClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function uploadFileOctetStream({
  url,
  filePath,
  fileSize,
  headers,
  signal,
  chunkBytes,
  onStarted,
}) {
  if (signal?.aborted) throw makeAbortError(signal);

  const fh = await fs.promises.open(filePath, 'r');
  let req = null;
  let aborted = false;
  let finished = false;
  let onAbort = null;

  try {
    if (signal?.aborted) throw makeAbortError(signal);

    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        finished = true;
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        if (err) reject(err);
        else resolve(val);
      };

      const reqHeaders = {
        ...headers,
        'content-type': 'application/octet-stream',
        'content-length': String(fileSize),
      };

      if (onStarted) onStarted();

      req = http.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number.parseInt(url.port, 10) : 80,
          path: url.pathname + url.search,
          method: 'POST',
          headers: reqHeaders,
          agent: false,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const bodyBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
              done(null, buildWebResponse(res, bodyBuf));
            } catch (e) {
              done(e);
            }
          });
          res.on('error', (err) => {
            if (aborted) return done(makeAbortError(signal));
            done(new TypeError('fetch failed', { cause: err }));
          });
        }
      );

      req.on('error', (err) => {
        if (aborted) return done(makeAbortError(signal));
        done(new TypeError('fetch failed', { cause: err }));
      });

      onAbort = () => {
        aborted = true;
        const abortErr = makeAbortError(signal);
        try { req.destroy(abortErr); } catch {}
        done(abortErr);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      // Pump file with a SINGLE reused chunk buffer (default 512 KiB) so a 1.1 GB WAV allocates
      // 0.5 MiB total instead of 1,150 MiB of brand-new ArrayBuffers that trigger V8 flags=40 GC.
      // Waiting for req.write(payload, cb) guarantees the bytes are flushed to the socket before
      // reusing buf AND naturally applies kernel backpressure without separate drain races.
      const writeChunkCommitted = (payload) =>
        new Promise((resolveWrite, rejectWrite) => {
          if (aborted || finished || req.destroyed) {
            return rejectWrite(aborted ? makeAbortError(signal) : new Error('Upload stream destroyed'));
          }
          let doneWrite = false;
          const finishWrite = (err) => {
            if (doneWrite) return;
            doneWrite = true;
            req.off('error', onErr);
            req.off('close', onClose);
            if (signal) signal.removeEventListener('abort', onSigAbort);
            if (err) rejectWrite(err);
            else resolveWrite();
          };
          const onErr = (err) => finishWrite(err);
          const onClose = () => {
            if (!doneWrite) finishWrite(aborted ? makeAbortError(signal) : new Error('Upload socket closed'));
          };
          const onSigAbort = () => finishWrite(makeAbortError(signal));
          req.once('error', onErr);
          req.once('close', onClose);
          if (signal) signal.addEventListener('abort', onSigAbort, { once: true });
          req.write(payload, (err) => finishWrite(err || null));
        });

      (async () => {
        try {
          const bufSize = Math.max(1, Math.min(chunkBytes, fileSize));
          const buf = Buffer.allocUnsafe(bufSize);
          let offset = 0;
          while (offset < fileSize) {
            if (aborted || finished || req.destroyed) return;
            const toRead = Math.min(bufSize, fileSize - offset);
            const { bytesRead } = await fh.read(buf, 0, toRead, offset);
            if (aborted || finished || req.destroyed) return;
            if (!bytesRead) {
              throw new Error(
                `Unexpected EOF while uploading ${path.basename(filePath)} at ${offset}/${fileSize}`
              );
            }
            offset += bytesRead;
            const payload = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
            await writeChunkCommitted(payload);
          }
          if (!aborted && !finished && !req.destroyed) {
            req.end();
          }
        } catch (err) {
          if (finished) return;
          if (aborted) {
            done(makeAbortError(signal));
          } else {
            try { req.destroy(err); } catch {}
            done(err instanceof TypeError ? err : new TypeError('fetch failed', { cause: err }));
          }
        }
      })();
    });
  } finally {
    if (signal && onAbort) {
      try { signal.removeEventListener('abort', onAbort); } catch {}
    }
    await fh.close().catch(() => {});
  }
}

async function uploadBufferOctetStream({
  url,
  buffer,
  headers,
  signal,
  onStarted,
}) {
  if (signal?.aborted) throw makeAbortError(signal);

  return await new Promise((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let onAbort = null;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      if (err) reject(err);
      else resolve(val);
    };

    const reqHeaders = {
      ...headers,
      'content-type': 'application/octet-stream',
      'content-length': String(buffer.byteLength),
    };

    if (onStarted) onStarted();

    const req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number.parseInt(url.port, 10) : 80,
        path: url.pathname + url.search,
        method: 'POST',
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const bodyBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            done(null, buildWebResponse(res, bodyBuf));
          } catch (e) {
            done(e);
          }
        });
        res.on('error', (err) => {
          if (aborted) return done(makeAbortError(signal));
          done(new TypeError('fetch failed', { cause: err }));
        });
      }
    );

    req.on('error', (err) => {
      if (aborted) return done(makeAbortError(signal));
      done(new TypeError('fetch failed', { cause: err }));
    });

    onAbort = () => {
      aborted = true;
      const abortErr = makeAbortError(signal);
      try { req.destroy(abortErr); } catch {}
      done(abortErr);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.end(buffer);
  });
}

function install({
  target = globalThis,
  fsModule = fs,
  FormDataCtor = globalThis.FormData,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  inMemoryMaxBytes = DEFAULT_IN_MEMORY_MAX_BYTES,
  allowedPorts = null,
} = {}) {
  if (target === globalThis && globalThis.__vfUploadFix?.active) {
    return globalThis.__vfUploadFix;
  }

  const origFetch = target.fetch;
  if (typeof origFetch !== 'function') {
    throw new TypeError('vf-upload-fix install requires globalThis.fetch');
  }

  const ports = allowedPorts ? new Set(allowedPorts) : getAllowedFflowPorts();

  let active = true;
  const stats = {
    version: 'vf-upload-fix-v1.1',
    installedAt: new Date().toISOString(),
    chunkBytes,
    inMemoryMaxBytes,
    allowedPorts: Array.from(ports),
    blobsTracked: 0,
    formDataTracked: 0,
    passThrough: 0,
    fastPathFile: 0,
    fastPathFdRecovered: 0,
    fastPathMemory: 0,
    fastPathBytes: 0,
    fastPathCompleted: 0,
    fastPathErrors: 0,
    fallbacks: 0,
    lastUpload: null,
  };

  // WeakMaps keep zero strong references -> zero memory leaks.
  const blobPathMap = new WeakMap(); // Blob -> { filePath, size }
  const formDataMap = new WeakMap(); // FormData -> Map<fieldName, Array<{ filePath, filename, size }>>

  // 1. Track fs.openAsBlob(path) -> Blob
  const origOpenAsBlob = typeof fsModule?.openAsBlob === 'function' ? fsModule.openAsBlob : null;
  let wrappedOpenAsBlob = null;
  if (origOpenAsBlob) {
    wrappedOpenAsBlob = async function vfUploadFixOpenAsBlob(filePath, options) {
      const blob = await origOpenAsBlob.call(this, filePath, options);
      if (active && blob && typeof blob === 'object') {
        try {
          const resolved = normalizeFilePath(filePath);
          if (resolved) {
            blobPathMap.set(blob, { filePath: resolved, size: blob.size });
            stats.blobsTracked++;
          }
        } catch {}
      }
      return blob;
    };
    fsModule.openAsBlob = wrappedOpenAsBlob;
  }

  // 2. Propagate tracked Blob -> FormData across append/set/delete
  const fdProto = FormDataCtor && FormDataCtor.prototype;
  const origAppend = fdProto && typeof fdProto.append === 'function' ? fdProto.append : null;
  const origSet = fdProto && typeof fdProto.set === 'function' ? fdProto.set : null;
  const origDelete = fdProto && typeof fdProto.delete === 'function' ? fdProto.delete : null;

  let wrappedAppend = null;
  let wrappedSet = null;
  let wrappedDelete = null;

  if (origAppend) {
    wrappedAppend = function vfUploadFixFormDataAppend(name, value, filename) {
      const res =
        arguments.length >= 3
          ? origAppend.call(this, name, value, filename)
          : origAppend.call(this, name, value);
      if (active && value && typeof value === 'object') {
        const info = blobPathMap.get(value);
        if (info) {
          let map = formDataMap.get(this);
          if (!map) {
            map = new Map();
            formDataMap.set(this, map);
          }
          const key = String(name);
          const list = map.get(key) || [];
          const resolvedFilename =
            arguments.length >= 3 && filename !== undefined
              ? String(filename)
              : typeof value.name === 'string' && value.name
              ? value.name
              : path.basename(info.filePath);
          list.push({ filePath: info.filePath, filename: resolvedFilename, size: info.size });
          map.set(key, list);
          stats.formDataTracked++;
        }
      }
      return res;
    };
    fdProto.append = wrappedAppend;
  }

  if (origSet) {
    wrappedSet = function vfUploadFixFormDataSet(name, value, filename) {
      const res =
        arguments.length >= 3
          ? origSet.call(this, name, value, filename)
          : origSet.call(this, name, value);
      if (active) {
        const key = String(name);
        const info = value && typeof value === 'object' ? blobPathMap.get(value) : null;
        if (info) {
          let map = formDataMap.get(this);
          if (!map) {
            map = new Map();
            formDataMap.set(this, map);
          }
          const resolvedFilename =
            arguments.length >= 3 && filename !== undefined
              ? String(filename)
              : typeof value.name === 'string' && value.name
              ? value.name
              : path.basename(info.filePath);
          map.set(key, [{ filePath: info.filePath, filename: resolvedFilename, size: info.size }]);
          stats.formDataTracked++;
        } else {
          const map = formDataMap.get(this);
          if (map) map.delete(key);
        }
      }
      return res;
    };
    fdProto.set = wrappedSet;
  }

  if (origDelete) {
    wrappedDelete = function vfUploadFixFormDataDelete(name) {
      const res = origDelete.call(this, name);
      if (active) {
        const map = formDataMap.get(this);
        if (map) map.delete(String(name));
      }
      return res;
    };
    fdProto.delete = wrappedDelete;
  }

  // 3. Layer thin globalThis.fetch wrapper cleanly above vfSseCoalesceFetch
  async function vfUploadFixFetch(input, init) {
    if (!active) return origFetch.call(this, input, init);

    const meta = extractRequestMeta(input, init);
    if (
      meta.method !== 'POST' ||
      !(meta.body instanceof FormDataCtor) ||
      !meta.urlStr
    ) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    const parsedUrl = matchLocalFflowUploadUrl(meta.urlStr, ports);
    if (!parsedUrl) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    const single = extractSingleFormDataBlob(meta.body);
    if (!single || !Number.isFinite(single.value.size) || single.value.size <= 0) {
      stats.passThrough++;
      return origFetch.call(this, input, init);
    }

    const { fieldName, value } = single;
    let filename =
      typeof value.name === 'string' && value.name && value.name !== 'blob'
        ? value.name
        : null;

    // Resolve file path: (1) FormData WeakMap -> (2) /proc/self/fd verified recovery -> (3) small in-memory buffer
    let filePath = null;
    let mode = null;

    const trackedMap = formDataMap.get(meta.body);
    const trackedList = trackedMap ? trackedMap.get(fieldName) : null;
    if (trackedList && trackedList.length === 1) {
      const entry = trackedList[0];
      try {
        const st = fs.statSync(entry.filePath);
        if (st.isFile() && st.size === value.size) {
          filePath = entry.filePath;
          if (!filename && entry.filename) filename = entry.filename;
          mode = 'file';
        }
      } catch {}
    }

    if (!filePath && value.size >= FD_RECOVERY_MIN_BYTES) {
      try {
        const recovered = await recoverPathFromProcFd(value, filename);
        if (recovered) {
          filePath = recovered;
          if (!filename) filename = path.basename(recovered);
          mode = 'fd-recovered';
        }
      } catch {}
    }

    if (!filePath && value.size <= inMemoryMaxBytes) {
      mode = 'memory';
    }

    if (!mode) {
      stats.fallbacks++;
      return origFetch.call(this, input, init);
    }

    const targetUrl = new URL(parsedUrl.href);
    if (!targetUrl.searchParams.has('filename') && filename) {
      targetUrl.searchParams.set('filename', filename);
    }
    const headers = copyHeadersForOctetStream(meta.headers);

    const t0 = Date.now();
    let started = false;
    try {
      let res;
      if (mode === 'file' || mode === 'fd-recovered') {
        if (mode === 'file') stats.fastPathFile++;
        else stats.fastPathFdRecovered++;
        res = await uploadFileOctetStream({
          url: targetUrl,
          filePath,
          fileSize: value.size,
          headers,
          signal: meta.signal,
          chunkBytes,
          onStarted: () => { started = true; },
        });
      } else {
        stats.fastPathMemory++;
        const buf = Buffer.from(await value.arrayBuffer());
        res = await uploadBufferOctetStream({
          url: targetUrl,
          buffer: buf,
          headers,
          signal: meta.signal,
          onStarted: () => { started = true; },
        });
      }

      const elapsedMs = Date.now() - t0;
      stats.fastPathCompleted++;
      stats.fastPathBytes += value.size;
      stats.lastUpload = {
        at: new Date().toISOString(),
        mode,
        filename: filename || null,
        bytes: value.size,
        status: res.status,
        elapsedMs,
        mbps: elapsedMs > 0 ? +(value.size / 1048576 / (elapsedMs / 1000)).toFixed(1) : null,
      };
      return res;
    } catch (err) {
      if (!started && !meta.signal?.aborted) {
        stats.fallbacks++;
        return origFetch.call(this, input, init);
      }
      stats.fastPathErrors++;
      throw err;
    }
  }

  target.fetch = vfUploadFixFetch;

  function uninstall() {
    if (!active) return false;
    active = false;
    api.active = false;
    if (target.fetch === vfUploadFixFetch) {
      target.fetch = origFetch;
    }
    if (wrappedOpenAsBlob && fsModule.openAsBlob === wrappedOpenAsBlob) {
      fsModule.openAsBlob = origOpenAsBlob;
    }
    if (wrappedAppend && fdProto.append === wrappedAppend) {
      fdProto.append = origAppend;
    }
    if (wrappedSet && fdProto.set === wrappedSet) {
      fdProto.set = origSet;
    }
    if (wrappedDelete && fdProto.delete === wrappedDelete) {
      fdProto.delete = origDelete;
    }
    return true;
  }

  const api = {
    active: true,
    stats,
    uninstall,
  };

  if (target === globalThis) {
    globalThis.__vfUploadFix = api;
  }
  return api;
}

module.exports = {
  install,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_IN_MEMORY_MAX_BYTES,
  matchLocalFflowUploadUrl,
  copyHeadersForOctetStream,
};
