'use strict';
// vf-custom:home-away-pod-v1 (2026-12-14, owner: Home PC was offline 30 min, "Sollte doch keinen Unterschied machen
// oder das gehoert gefixt"). Text recognition (OCR) and SigLIP ranking run on the Home PC. Without it both fell back to
// ONE native slot on the overloaded server, where each call hung up to its 180 s limit: 24-32 calls per 10 minutes
// instead of ~390, so the whole b-roll chain stood and the Vultr pod had nothing to trim.
// The pod runs the stock image service (port 8001: /ocr and /embed, SigLIP on its A16). This module sends both there
// while the Home PC does not answer, and goes back by itself.
//   away   = no successful Home health answer of that service for AWAY_MS (the app's own window is 120 s)
//   hang   = a call already under way to the Home PC is repeated on the pod as soon as the Home PC counts as away
//   pod    = must answer /health itself, otherwise everything stays as it was (native recovery)
//   assist = (v1.1, after the pod's OCR moved to its GPU: ~550 pictures a minute, Home ~150-300) while the Home PC is
//            there, OCR requests beyond its own places run on the pod, up to assistSlots; a pod error then goes Home
//   native = (v1.2) calls that would run on the server's own single slot (admitted there directly, or a recovery) go to
//            the pod first: on the overloaded server nearly every one ended at its 180 s limit, one after the other
//   direct = (v1.4, 14.12.2026 the Vultr pod is gone, owner: "muss nun alles ohne vultr funktionieren") without a pod such
//            native OCR calls go to the Home PC's OCR instead, two at a time; only if that fails they stay on the server.
//            v1.5: the same for rankings. Every ranking the Home PC refused in a busy moment (HTTP 503) waited for the one
//            server slot (~6 min each); on 14.12. 62 of them filled all 72 places and OCR stood still for 9 minutes
//   again  = (v1.5) a Home call refused for a passing reason is repeated after 2, 4, 8, 12, 16 and 20 s before it
//            becomes such a recovery
// Knob /data/runtime/vf-home-away-pod.json: {"enabled": true, "ocrSlots": 8, "rankSlots": 6, "assistSlots": 6, "force": false};
// assistSlots 0 = no help; force = pretend the Home PC is away (drill). Read every 2 s. Status: globalThis.__vfHomeAwayPod.status()
const fs = require('node:fs');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const homeOcr = require('./home-ocr.cjs');

const VERSION = 'home-away-pod-v1.5';
const AGAIN_MS = [2000, 4000, 8000, 12000, 16000, 20000];
const PASSING = /HTTP 50\d|HTTP 429|fetch failed|ECONN|socket|timeout|timed out|unavailable, busy|terminated/i;
const AWAY_MS = 20000, POD_FRESH_MS = 20000, PORT = 8001, POLL_MS = 250;
const MODEL_ID = 'google/siglip2-base-patch16-384', MODEL_REVISION = 'f775b65a79762255128c981547af89addcfe0f88';
const RUNTIME = process.env.VF_RUNTIME_DIR || '/data/runtime';
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const whole = (value, low, high, standard) => Number.isInteger(value) && value >= low && value <= high ? value : standard;

function simpleBudget(maxBytes = 384 * 1024 * 1024) {
  let held = 0;
  return { open(base = 4 * 1024 * 1024) {
    let mine = 0, closed = false;
    const grow = n => { if (closed || held + n > maxBytes) throw Object.assign(Error('pod image buffer'), { code: 'VF_HOME_SIGLIP_FALLBACK' }); held += n; mine += n; };
    grow(base);
    return { addBytes: n => grow(n * 3), close() { if (!closed) { closed = true; held -= mine; } } };
  }, stats: () => ({ heldBytes: held, maxBytes }) };
}

function createBackend({ readKnob = () => readJson(RUNTIME + '/vf-home-away-pod.json'), readPod = () => readJson(RUNTIME + '/vf-static-pod.json'),
  readKey = pod => fs.readFileSync(pod?.keyFile || RUNTIME + '/vf-static-pod.key', 'utf8').trim(), fetcher = fetch, now = Date.now } = {}) {
  let knob = { enabled: true, force: false, ocrSlots: 8, rankSlots: 6, assistSlots: 6 }, knobAt = -Infinity, busy = false, health = null, healthAt = 0, base = null, key = null;
  const config = () => {
    if (now() - knobAt >= 2000) {
      knobAt = now(); const k = readKnob() || {};
      knob = { enabled: k.enabled !== false, force: k.force === true, ocrSlots: whole(k.ocrSlots, 1, 12, 8), rankSlots: whole(k.rankSlots, 1, 12, 6), assistSlots: whole(k.assistSlots, 0, 8, 6) };
    }
    return knob;
  };
  const headers = () => ({ Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' });
  const probe = async () => {
    if (busy) return; busy = true;
    try {
      const pod = readPod();
      if (!config().enabled || pod?.enabled !== true || !/^[0-9a-zA-Z.-]{3,80}$/.test(String(pod.host || ''))) { health = null; healthAt = 0; return; }
      key = readKey(pod); base = `http://${pod.host}:${PORT}`;
      if (key.length < 16) throw Error('pod key');
      const response = await fetcher(base + '/health', { headers: headers(), signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw Error('pod health HTTP ' + response.status);
      const value = await response.json();
      if (value.status !== 'ok' || value.fake_mode === true) throw Error('pod image service not usable');
      health = value; healthAt = now();
    } catch (error) { if (now() - healthAt >= POD_FRESH_MS) health = null; backend.lastProbeError = String(error?.message || error).slice(0, 120); } finally { busy = false; }
  };
  const backend = { config, probe, headers, lastProbeError: null, base: () => base,
    ready: () => config().enabled && health !== null && now() - healthAt < POD_FRESH_MS,
    gpuReady: () => backend.ready() && health.device === 'cuda' && health.model_loaded === true,
    health: () => health, healthAt: () => healthAt };
  return backend;
}

// The pod's web server closes idle connections after 5 s; a request sent on such a connection fails at once ("fetch
// failed"). Both jobs can be asked again safely, so one repeat on a fresh connection.
async function fetchAgain(fetcher, url, options) {
  try { return await fetcher(url, options); }
  catch (error) {
    if (options.signal?.aborted || error?.name !== 'TypeError') throw error;
    try { return await fetcher(url, options); }
    catch (second) { throw options.signal?.aborted ? second : Error(`${second?.message || second} (${second?.cause?.code || second?.cause?.message || 'no cause'})`); }
  }
}

function pause(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

async function readLimited(response, limit, signal) {
  const chunks = []; let size = 0;
  for await (const chunk of response.body) { signal?.throwIfAborted(); size += chunk.length; if (size > limit) throw Error('pod response limit'); chunks.push(chunk); }
  return Buffer.concat(chunks).toString('utf8');
}

// the request function home-ocr.cjs createSender() expects, answered by the pod
function createOcrRequest({ backend, fetcher = fetch }) {
  return async (path, body, signal) => {
    if (path !== '/ocr') throw Error('pod OCR path');
    const response = await fetchAgain(fetcher, backend.base() + '/ocr', { method: 'POST', headers: backend.headers(), body: JSON.stringify(body), signal });
    if (!response.ok) { await response.body?.cancel?.().catch(() => {}); throw Error('OCR HTTP ' + response.status); }
    return JSON.parse(await readLimited(response, 4 * 1024 * 1024, signal));
  };
}

// lets createHomeSiglipRankSender talk to the stock /embed task interface instead of the Home PC's /rank
function createRankFetch({ backend, fetcher = fetch, pollMs = POLL_MS, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
  return async (target, options = {}) => {
    const url = String(target?.href || target);
    if (url === backend.base() + '/siglip/health') return json({ ready: backend.gpuReady(), model_id: MODEL_ID, model_revision: MODEL_REVISION, multi_query: true,
      text_modes: ['siglip2'], transferLimits: { siglipMaxImageMb: 1024 }, active_tasks: 0 });
    if (url !== backend.base() + '/siglip/rank') return fetcher(target, options);
    const body = JSON.parse(options.body), signal = options.signal;
    const request = { query: body.query, candidates: body.candidates.map(c => ({ id: c.id, data_base64: c.image_base64, metadata: c.metadata || {} })) };
    for (const name of ['queries', 'negative_queries', 'negative_weight']) if (body[name] !== undefined) request[name] = body[name];
    const submitted = await fetchAgain(fetcher, backend.base() + '/embed', { method: 'POST', headers: backend.headers(), body: JSON.stringify(request), signal });
    if (!submitted.ok) { await submitted.body?.cancel?.().catch(() => {}); throw Error('pod embed HTTP ' + submitted.status); }
    const id = JSON.parse(await readLimited(submitted, 65536, signal)).task_id;
    if (!/^[\w-]{4,80}$/.test(String(id))) throw Error('pod embed task');
    try {
      for (;;) {
        await sleep(pollMs); signal?.throwIfAborted();
        const answer = await fetchAgain(fetcher, `${backend.base()}/embed/${id}`, { headers: backend.headers(), signal });
        if (!answer.ok) { await answer.body?.cancel?.().catch(() => {}); throw Error('pod embed HTTP ' + answer.status); }
        const value = JSON.parse(await readLimited(answer, 4 * 1024 * 1024, signal));
        if (value.status === 'queued' || value.status === 'processing') continue;
        if (value.status !== 'completed') throw Error('pod embed ' + String(value.status).slice(0, 20));
        return json(value);
      }
    } catch (error) {
      if (signal?.aborted) void fetcher(`${backend.base()}/embed/${id}`, { method: 'DELETE', headers: backend.headers(), signal: AbortSignal.timeout(5000) }).catch(() => {});
      throw error;
    }
  };
}

function install({ client, ocr, siglipHealth, podSiglip, queue, getScope, isRecovery, isNative = () => false, backend, sendOcr, rankPod, sendHomeOcr = null, sendHomeRank = null, againMs = AGAIN_MS, now = Date.now,
  schedule = (fn, ms) => setInterval(fn, ms), awayMs = AWAY_MS, newId = () => crypto.randomUUID() }) {
  const state = { version: VERSION, at: new Date(now()).toISOString(), ocr: { pod: 0, failed: 0, moved: 0, assist: 0, again: 0 }, rank: { pod: 0, failed: 0, moved: 0, again: 0 }, native: { ocr: 0, rank: 0, homeOcr: 0, homeRank: 0, homeFailed: 0 },
    awaySince: { ocr: null, rank: null }, episodes: { ocr: 0, rank: 0 }, lastError: null };
  const seen = { ocr: () => Number(ocr.snapshot().checkedAt) || 0, rank: () => Number(siglipHealth.snapshot().checkedAt) || 0 };
  const originals = { snapshot: ocr.snapshot, tick: ocr.tick, request: client.request, capacity: podSiglip.capacity, rank: podSiglip.rank };
  seen.ocr = () => Number(originals.snapshot.call(ocr).checkedAt) || 0;
  const startedAt = now();
  const homeAway = kind => backend.config().force || now() - Math.max(seen[kind](), startedAt) > awayMs;
  const usable = kind => kind === 'ocr' ? backend.ready() : backend.gpuReady();
  const onPod = kind => homeAway(kind) && usable(kind);
  const note = () => { for (const kind of ['ocr', 'rank']) {
    if (homeAway(kind)) { if (state.awaySince[kind] === null) { state.awaySince[kind] = new Date(now()).toISOString(); state.episodes[kind]++; console.warn(`[home-away-pod] Home PC ${kind} away, ${usable(kind) ? 'pod takes over' : 'pod not ready'}`); } }
    else if (state.awaySince[kind] !== null) { console.info(`[home-away-pod] Home PC ${kind} back since ${state.awaySince[kind]}`); state.awaySince[kind] = null; }
  } };

  let homeBusy = 0;
  const homePlaces = value => whole(value?.health?.capacity, 1, 16, 4);
  const assisting = value => value?.ready === true && !homeAway('ocr') && backend.ready() ? backend.config().assistSlots : 0;

  ocr.snapshot = function () {
    const value = originals.snapshot.call(ocr);
    if (!onPod('ocr')) {
      const extra = assisting(value);
      return extra ? { ...value, capacity: homePlaces(value) + extra, homeCapacity: homePlaces(value), health: { ...value.health, capacity: homePlaces(value) + extra }, assist: extra } : value;
    }
    const slots = backend.config().ocrSlots;
    return { ...value, ready: true, capacity: slots, health: { ...(value.health || {}), ready: true, contract: ocr.contract, capacity: slots, backend: 'vultr-pod' }, viaPod: true };
  };
  ocr.tick = function () {
    if (!onPod('ocr')) return originals.tick.call(ocr);
    for (const waiter of queue.__vfAwayWaiters()) if (waiter.resourceKey === 'siglip' && waiter.homeKind === 'siglip-server') { waiter.homeKind = 'siglip-home-candidate'; waiter.__vfOcrCandidate = true; }
    queue.drain();
  };
  podSiglip.capacity = () => originals.capacity.call(podSiglip) + (onPod('rank') && !(Number(siglipHealth.getCapacity()) > 0 && !backend.config().force) ? backend.config().rankSlots : 0);
  podSiglip.rank = body => onPod('rank') ? rankPod(body) : originals.rank.call(podSiglip, body);

  const results = new Map();
  const runPod = async (kind, body, scope, options) => {
    try { const value = kind === 'ocr' ? await sendOcr(body, scope, options) : await rankPod(body, scope); if (!value) throw Error('pod gave no result'); state[kind].pod++; return value; }
    catch (error) { scope.signal?.throwIfAborted(); state[kind].failed++; state.lastError = `${kind}: ${String(error?.message || error).slice(0, 160)}`;
      throw error?.code === 'VF_HOME_SIGLIP_FALLBACK' ? error : Object.assign(Error('pod requires native recovery: ' + state.lastError), { code: 'VF_HOME_SIGLIP_FALLBACK' }); }
  };
  const finish = (kind, value) => {
    if (kind === 'ocr') return value;
    const id = 'vfpod-away-' + newId(); results.set(id, value); while (results.size > 256) results.delete(results.keys().next().value);
    const timer = setTimeout(() => results.delete(id), 120000); timer.unref?.();
    return { task_id: id, status: 'queued' };
  };
  const wrapped = async function (path, options = {}) {
    const text = String(path);
    if (text.startsWith('/embed/') && results.has(text.slice(7))) return results.get(text.slice(7));
    const post = String(options.method || '').toUpperCase() === 'POST', kind = !post ? null : text === '/ocr' && Array.isArray(options.body?.images) ? 'ocr' : text === '/embed' && Array.isArray(options.body?.candidates) ? 'rank' : null;
    const scope = kind && !isRecovery() ? getScope() : null;
    if (!scope) {
      // only work that holds the server's SigLIP slot; a job already running on the pod has pod-local picture addresses
      if (kind && usable(kind) && isNative()) {
        const own = { signal: options.signal instanceof AbortSignal ? options.signal : undefined };
        try { const answer = finish(kind, await runPod(kind, options.body, own, options)); state.native[kind]++; return answer; } catch { own.signal?.throwIfAborted(); }
      }
      const direct = kind === 'ocr' ? sendHomeOcr && originals.snapshot.call(ocr).ready === true : kind === 'rank' ? sendHomeRank && Number(siglipHealth.getCapacity()) > 0 : null;
      if (direct && backend.config().enabled && isNative() && !homeAway(kind)) {
        const own = { signal: options.signal instanceof AbortSignal ? options.signal : undefined };
        try {
          const answer = kind === 'ocr' ? await sendHomeOcr(options.body, own, options) : await sendHomeRank(options.body, own);
          if (!answer) throw Error('Home PC gave no result');
          state.native[kind === 'ocr' ? 'homeOcr' : 'homeRank']++; return finish(kind, answer);
        } catch (error) { own.signal?.throwIfAborted(); state.native.homeFailed++; state.lastError = `home ${kind}: ${String(error?.message || error).slice(0, 160)}`; }
      }
      return originals.request.call(this, path, options);
    }
    if (onPod(kind)) return finish(kind, await runPod(kind, options.body, scope, options));
    if (kind === 'ocr') {
      const value = originals.snapshot.call(ocr);
      if (homeBusy >= homePlaces(value) && assisting(value)) {
        try { const answer = await runPod(kind, options.body, scope, options); state.ocr.assist++; return answer; } catch { scope.signal?.throwIfAborted(); }
      }
      homeBusy++;
    }
    // under way to the Home PC: repeat on the pod as soon as the Home PC counts as away
    let timer, done = false;
    const leave = () => { if (kind === 'ocr') homeBusy--; };
    let call; try { call = Promise.resolve(originals.request.call(this, path, options)); } catch (error) { call = Promise.reject(error); }
    const home = call.then(value => { leave(); return { value }; }, error => { leave(); return { error }; });
    const away = new Promise(resolve => { timer = schedule(() => { if (!done && onPod(kind)) resolve({ moved: true }); }, 1000); timer?.unref?.(); });
    const first = await Promise.race([home, away]); done = true; clearInterval(timer);
    // a Home transport error goes to the pod too, before the single native slot; a bad picture stays with the native path
    const transportError = first.error?.code === 'VF_HOME_SIGLIP_FALLBACK' && usable(kind) && !/HTTP 4|image|limit|base64|buffer|invalid|unsupported/i.test(String(first.error.message));
    if (first.moved || transportError) { state[kind].moved++; return finish(kind, await runPod(kind, options.body, scope, options)); }
    let error = first.error;
    if (error?.code === 'VF_HOME_SIGLIP_FALLBACK' && backend.config().enabled) for (const ms of againMs) {
      if (!PASSING.test(String(error.message)) || homeAway(kind)) break;
      await pause(ms, scope.signal);
      try { const value = await originals.request.call(this, path, options); state[kind].again++; return value; } catch (next) { scope.signal?.throwIfAborted(); error = next; if (next?.code !== 'VF_HOME_SIGLIP_FALLBACK') break; }
    }
    if (error) throw error;
    return first.value;
  };
  for (const name of Object.getOwnPropertyNames(originals.request)) if (name.startsWith('__vf')) wrapped[name] = originals.request[name];
  client.request = wrapped;
  const timer = schedule(() => { note(); void backend.probe(); }, 5000); timer?.unref?.(); void backend.probe();
  return { state, timer, backend, homeAway, onPod, status: () => ({ ...state, homeBusy, away: { ocr: homeAway('ocr'), rank: homeAway('rank') }, onPod: { ocr: onPod('ocr'), rank: onPod('rank') },
    pod: { ready: backend.ready(), gpu: backend.gpuReady(), checkedAgoMs: backend.healthAt() ? now() - backend.healthAt() : null, lastProbeError: backend.lastProbeError }, knob: backend.config() }),
    uninstall() { clearInterval(timer); if (client.request === wrapped) client.request = originals.request; ocr.snapshot = originals.snapshot; ocr.tick = originals.tick; podSiglip.capacity = originals.capacity; podSiglip.rank = originals.rank; } };
}

async function start({ client, fflow, getWaiters = () => globalThis.__vfSchedulerLane('siglip').waiters, transport = null, transfer = null } = {}) {
  if (globalThis.__vfHomeAwayPod) return globalThis.__vfHomeAwayPod;
  const ocr = globalThis.__vfHomeOcr, siglipHealth = globalThis.__vfHomeSiglipHealth, podSiglip = globalThis.__vfPodSiglip, queue = globalThis.__vfHomeSiglipQueue;
  const getScope = globalThis.__vfHomeSiglipScope, isRecovery = globalThis.__vfHomeSiglipRecovery;
  if (!client?.request || !ocr?.snapshot || !siglipHealth?.snapshot || !podSiglip?.rank || !queue?.drain || !getScope || !isRecovery) throw Error('home-away-pod: image routing not ready');
  const { createHomeSiglipRankSender } = transport || await import('./home-siglip-transport.mjs');
  const { readTransferRuntime } = transfer || await import('./pc-transfer-api.mjs');
  queue.__vfAwayWaiters = getWaiters;
  const backend = createBackend(), budget = simpleBudget();
  const sendOcr = homeOcr.createSender({ budget, fflow, readToken: () => 'pod', getCapacity: () => backend.config().ocrSlots, request: createOcrRequest({ backend }) });
  const ownScope = new AsyncLocalStorage(); // a native call has no Home scope, the senders need one for its signal
  const sendHomeOcr = homeOcr.createSender({ budget, fflow, getCapacity: () => 2,
    readToken: () => fs.readFileSync(process.env.VF_PC_BOOST_TOKEN_FILE || RUNTIME + '/pc-boost-token', 'utf8').trim() });
  const readBoost = () => readJson(process.env.VF_PC_BOOST_CONFIG || RUNTIME + '/pc-boost.json') || {};
  const homeRank = createHomeSiglipRankSender({ getScope: () => ownScope.getStore() || null, budget, fflow, readConfig: readBoost, readTransfer: () => readTransferRuntime().limits,
    readToken: () => fs.readFileSync(process.env.VF_PC_BOOST_TOKEN_FILE || RUNTIME + '/pc-boost-token', 'utf8').trim(),
    url: (process.env.VF_PC_BOOST_SIGLIP_URL || 'http://10.0.3.1:18194').replace(/\/$/, ''), submitGate: { acquire: async () => () => {} } });
  const sendHomeRank = (body, scope) => ownScope.run(scope, () => homeRank(body));
  let sender = null, senderBase = null;
  const rankPod = (body, scope) => {
    if (senderBase !== backend.base()) { senderBase = backend.base(); sender = createHomeSiglipRankSender({ getScope: () => ownScope.getStore() || getScope(), budget, fflow, url: senderBase + '/siglip', fetcher: createRankFetch({ backend }),
      readConfig: () => ({ enabled: true, siglipEnabled: true, siglipConcurrency: backend.config().rankSlots }), readToken: () => 'pod-key-in-header', readTransfer: () => readTransferRuntime().limits }); }
    return scope ? ownScope.run(scope, () => sender(body)) : sender(body);
  };
  return globalThis.__vfHomeAwayPod = install({ client, ocr, siglipHealth, podSiglip, queue, getScope, isRecovery, isNative: () => globalThis.__vfHomeSiglipNative?.() === true, backend, sendOcr, rankPod, sendHomeOcr, sendHomeRank });
}

module.exports = { VERSION, AWAY_MS, MODEL_ID, MODEL_REVISION, createBackend, createOcrRequest, createRankFetch, simpleBudget, install, start };
