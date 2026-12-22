// VidForge Custom layer (server side). Loaded by the stock bundle through one import; everything else
// is reached through thin hooks installed by apply.py. Missing required hooks fail the build.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { installPcBoost } from './pc-boost-api.mjs';
import homeHealthChannel from './home-health-channel.cjs';
import { installTransferControls, readTransferRuntime } from './pc-transfer-api.mjs';
import { mapAdmissionStats } from './map-admission.mjs';
import { ffmpegAdmissionStats } from './ffmpeg-admission.mjs';
import { chunkStallMs } from './chunk-stall.mjs';
import { installModControls, modEnabled } from './mod-controls.mjs';
import { customPage } from './custom-page.mjs';
import { installMotionOffload } from './home-graphics/motion-offload/server-integration.mjs';
import { installMapOffload } from './home-graphics/map-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(HERE, '../../public');
export const VERSION = 'vf-custom 1';
import { extendSourcingBudget as _extendSourcingBudget } from './sourcing-deadline.mjs';
import { createThumbnailOpenluxHooks as _createThumbnailOpenluxHooks } from './thumbnail-openlux.mjs';
import thumbnailSubjectIdentity from './thumbnail-subject-identity.cjs';
import longAssembly from './long-assembly.cjs';
import finalHash from './final-hash.cjs';
import hashBufferReuse from './hash-buffer-reuse.cjs';
import renderMemoryFairness from './render-memory-fairness.cjs';
import surplusModelKeys from './surplus-model-keys.cjs';
import schedulerHotpath from './scheduler-hotpath.cjs';
import archiveFallback from './archive-fallback.cjs';
import stepsParseMemo from './steps-parse-memo.cjs';
import drainThrottle from './drain-throttle.cjs';
import keyRegionsFast from './key-regions-fast.cjs';
import homeRemote from './home-graphics/remote-active.cjs';
import homeMotionDispatch from './home-motion-dispatch.cjs';
import homeMotionValidation from './home-motion-validation.cjs';
import runpodBurst from './runpod/burst-controller.cjs';
import runpodPool from './runpod-pool.cjs';
import longVideoCap from './long-video-cap.cjs';
import authRetry from './auth-retry.cjs';
import chunkAuthRetry from './chunk-auth-retry.cjs';
import costThrottle from './cost-recompute-throttle.cjs';
import pauseMapRelease from './pause-map-release.cjs';
import sseDataDetector from './sse-data-detector.cjs';
import abortAnyRelay from './abort-any-relay.cjs';
import tempRmAsync from './temp-rm-async.cjs';
import podRescue from './pod-rescue.cjs';
import oversizeChunk from './oversize-chunk.cjs';
import podOverflow from './pod-overflow.cjs';
import thumbnailGuard from './thumbnail-guard.cjs';
import thumbnailDirections from './thumbnail-directions.cjs';
import thumbnailAlways from './thumbnail-always.cjs';
import sttGlitchRetry from './stt-glitch-retry.cjs';

// 2026-11-18: short videos starved behind long ones hit the stock chunkRender step deadline (max(2 h, 15 min per
// chunk), computed once at step start) and failed ("21 chunk(s) did not settle within 405 min ... queued behind
// other videos"), burning auto-retries. Generous deadline (owner: raise timeouts, not lower parallelism); real
// hangs are still caught by the separate stall timer (VIDFORGE_CHUNK_RENDER_STALL_MS, >= 5 h without progress).
if (process.env.VIDFORGE_CHUNK_RENDER_TIMEOUT_MS == null || String(process.env.VIDFORGE_CHUNK_RENDER_TIMEOUT_MS).trim() === '') {
  process.env.VIDFORGE_CHUNK_RENDER_TIMEOUT_MS = String(96 * 3600e3);
}
// 02.12.2026 (owner: "Broll image spinnt auch wieder fixe es zuerst"): image searches waited ~17 min in the search queue during
// one big video's search wave and then hit the stock 20-min search deadline (VIDFORGE_SEARCH_POLL_TIMEOUT_MS default), so the
// segments got AI stills instead of web images. 60 min gives the queue time to drain; search workers stay at the owner's 20.
if (process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS == null || String(process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS).trim() === '') {
  process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS = String(60 * 60e3);
}
// 21.12.2026 (owner: "Schau ob das fuer uns relevant ist", finding from the test VidForge): a second, shorter limit counts
// from the moment a search task starts processing (VF_IMAGE_SEARCH_PROCESSING_TIMEOUT_MS, stock 4 min); when it runs out the
// API cancels the task ("search task stuck in processing") and throws away the images already found -> AI still. Our guard
// saw such tasks under load (up to 8 at once). 10 min; the overall deadline above stays 60 min.
if (process.env.VF_IMAGE_SEARCH_PROCESSING_TIMEOUT_MS == null || String(process.env.VF_IMAGE_SEARCH_PROCESSING_TIMEOUT_MS).trim() === '') {
  process.env.VF_IMAGE_SEARCH_PROCESSING_TIMEOUT_MS = String(10 * 60e3);
}
// clipvault-search-hold-v1 (2026-12-16): switch off the bundle's ClipVault search pause (threshold 0) unless the
// environment sets it; the pause refused every footage search for up to 35 min while ClipVault was only slow and
// sent whole videos' b-roll to pictures. See clipvault-search-hold.cjs.
try { process.getBuiltinModule('module').createRequire(import.meta.url)('./clipvault-search-hold.cjs').apply(process.env); }
catch (error) { console.warn('[vf-custom] clipvault-search-hold not applied: ' + (error && error.message)); }
import jobPriority from './job-priority.cjs';
import fflowResubmit from './fflow-resubmit.cjs';
import fflowSubmitDeadline from './fflow-submit-deadline.cjs';
import brollReuse from './broll-reuse.cjs';
import spawnProxy from './spawn-proxy.cjs';
import procScan from './proc-scan-cache.cjs';
import segmentFallbacks from './segment-fallbacks.cjs';
import noCardGuard from './no-card-guard.cjs';
import queueActions from './queue-actions.cjs';
import frameshiftRoute from './home-graphics/motion-offload/frameshift-route.cjs';
import sourceTextAlignment from './source-text-alignment.cjs';
import { getMotionConfiguration } from './home-graphics/motion-offload/binding.mjs';
export { fishFreeModel, fishFreeAvailable } from './fish-free.mjs';
import { createCompatibleConcat as _createCompatibleConcat } from './stream-compat.mjs';
import { wrapMapAdmissionCheck as _wrapMapAdmissionCheck, wrapMapWaiterChoice as _wrapMapWaiterChoice } from './map-admission.mjs';
import { wrapFfmpegAdmissionCheck as _wrapFfmpegAdmissionCheck } from './ffmpeg-admission.mjs';
import { installGpuRenderEvents as _installGpuRenderEvents } from './gpu-render-events.mjs';
import { installHomeAdmission as _installHomeAdmission, wrapHomeFflowClient as _wrapHomeFflowClient, wrapHomeRamEstimate as _wrapHomeRamEstimate } from './home-queue.mjs';
export { withoutHomeFfmpegLane } from './home-queue.mjs';
import { installHomeLibraryTrim as _installHomeLibraryTrim } from './home-library-trim.mjs';
import { installHomeSiglipStartup as _installHomeSiglipStartup } from './home-siglip.mjs';
import { wrapHomeNormalizeExec as _wrapHomeNormalizeExec } from './home-normalize.mjs';
export { nativeNormalizeRequest, canHomeNormalizeFilter } from './home-normalize.mjs';
import { installHomeDirect as _installHomeDirect } from './home-direct.mjs';
export { modEnabled };
export function repairSourceTimeline(options) {
  return modEnabled('sourceTextAlignment') ? sourceTextAlignment.repairSourceTimeline(options) : options.aligned;
}
export function createThumbnailSubjectHooks(builders) {
  const enabled = modEnabled('thumbnailIdentity');
  if (enabled) thumbnailSubjectIdentity.validateTemplates(builders);
  return thumbnailSubjectIdentity.createThumbnailSubjectHooks({ enabled,
    onError: (_kind, reason) => report('thumbnailIdentity', false, reason) });
}

export function extendSourcingBudget(original) { return modEnabled('sourcingDeadline') ? _extendSourcingBudget(original) : original; }
export function createThumbnailOpenluxHooks(options) {
  return modEnabled('thumbnailOpenlux') ? _createThumbnailOpenluxHooks(options) : { wrapCli: fn => fn, wrapGenerate: fn => fn };
}
export function createCompatibleConcat(original, options) {
  return _createCompatibleConcat(original, { ...options, convertUnsafe: modEnabled('streamCompat') });
}
export function createLongSafeJoin(original, options) {
  if (!modEnabled('streamCompat')) return original;
  const safe = longAssembly.createLongAssembly(options);
  return _createCompatibleConcat(safe.createJoin(), { ...options, key: 'chunkPaths', convertUnsafe: true });
}
export function validateLongCopy(paths, target, options) {
  return modEnabled('streamCompat') ? longAssembly.createLongAssembly({ probe: options.probe }).validate(paths, target, options) : false;
}
export function createFinalHasher(original, options) {
  if (!modEnabled('streamCompat')) return original;
  const cooperative = finalHash.createFinalHasher(original, options);
  // hash-buffer-reuse.cjs (2026-11-30): the same hashes without a new 1 MB Buffer per block. The cooperative
  // hasher reads through an fs.ReadStream, which allocates a fresh Buffer per read: 12 MB per second of 1 MB
  // Buffers, the main reason V8 started a full garbage collection of the API every ~9 s.
  // Off: /data/runtime/vf-hash-buffer-reuse.json {"enabled": false} (read at start), at run time
  // globalThis.__vfHashReuse.state.enabled = false. Any failure here keeps the cooperative hasher.
  try {
    if (options && options.onlyFinalFiles) return cooperative;
    const state = { enabled: true };
    try {
      const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-hash-buffer-reuse.json', 'utf8'));
      if (knob && knob.enabled === false) state.enabled = false;
    } catch { /* no knob file: on */ }
    const reusing = hashBufferReuse.createReusingHasher(cooperative, { enabled: () => state.enabled });
    globalThis.__vfHashReuse = { stats: reusing.stats, version: hashBufferReuse.VERSION, state };
    return reusing;
  } catch (error) {
    console.warn('[vf-custom] hash-buffer-reuse not installed: ' + (error && error.message));
    return cooperative;
  }
}
export function wrapMapAdmissionCheck(original, ...args) { return modEnabled('mapAdmission') ? _wrapMapAdmissionCheck(original, ...args) : original; }
export function wrapMapWaiterChoice(original, ...args) { return modEnabled('mapAdmission') ? _wrapMapWaiterChoice(original, ...args) : original; }
export function createRenderFocusState(native) { return schedulerHotpath.createFocusState(native); }
// B-roll resume safety (broll-reuse-install.py): never re-search a rendered B-roll video.
export function brollFinalReuse(input) { return brollReuse.brollFinalReuse(input); }
export function stableSegmentInput(segment) { return brollReuse.stableSegmentInput(segment); }
// Main-thread relief: native ffmpeg/ffprobe execs are spawned by a small helper (spawn-proxy.cjs).
if (process.env.VF_SPAWN_PROXY !== '0') { try { spawnProxy.install(); } catch (error) { console.error('[vf-custom] spawn proxy unavailable', error); } }
// 2026-11-26: reuse warm headless Chromium contexts for ASo SFX & contract-gate probes.
if (process.env.VF_WARM_PROBE_CHROME !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./warm-probe-chrome.cjs').install(); } catch (error) { console.error('[vf-custom] warm-probe-chrome unavailable', error); } }
// 2026-11-27: offload chunk-fx & all chunk-layers to Home NVENC GPU (live knob /data/runtime/vf-home-gpu-cuts.json).
try { process.getBuiltinModule('module').createRequire(import.meta.url)('./home-gpu-cuts.cjs').install(); } catch (error) { console.error('[vf-custom] home-gpu-cuts unavailable', error); }
// 2026-12-18: GOP-splice runs of NVENC base chunks go to the Home GPU encoder, so the stock splice matches (live knob /data/runtime/vf-home-gop-run.json; splice switch /data/runtime/vf-gop-preflight.off).
try { process.getBuiltinModule('module').createRequire(import.meta.url)('./home-gop-run.cjs').install(); } catch (error) { console.error('[vf-custom] home-gop-run unavailable', error); }
// 2026-11-28: optimize VPS-local FFmpeg spawns underneath home-gpu-cuts (live knob /data/runtime/vf-ffmpeg-boost.json).
if (process.env.VF_FFMPEG_BOOST !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-ffmpeg-boost.cjs').install(); } catch (error) { console.error('[vf-custom] vf-ffmpeg-boost unavailable', error); } }
// 2026-11-28: WAL-safe SQLite pragmas + checkpoint heartbeat throttle + short app_settings read cache.
if (process.env.VF_SQLITE_TURBO !== '0') { try { const req = process.getBuiltinModule('module').createRequire(import.meta.url); let Db; try { Db = req('better-sqlite3'); } catch { Db = req('/app/node_modules/better-sqlite3'); } req('./vf-sqlite-turbo.cjs').install({ Database: Db }); } catch (error) { console.error('[vf-custom] vf-sqlite-turbo unavailable', error); } }
// 2026-11-28: coalesce tiny LLM SSE micro-chunks (e.g. 1-byte "\n" frames -> >5k chunks/s) to eliminate $O() setTimeout/Promise.race GC storms.
if (process.env.VF_SSE_COALESCE !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-sse-coalesce.cjs').install(); } catch (error) { console.error('[vf-custom] vf-sse-coalesce unavailable', error); } }
// 2026-11-29: fast single-pread in-memory Blob for fs.openAsBlob (<= 25 MiB) to eliminate 64 KiB FileBlob upload crawl on STT/external uploads.
if (process.env.VF_OPENASBLOB_FAST !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-openasblob-fast.cjs').install(); } catch (error) { console.error('[vf-custom] vf-openasblob-fast unavailable', error); } }
// 2026-11-29: fast 8 MiB application/octet-stream upload for local fflow POST /v1/upload (avoids 64 KiB openAsBlob crawl + Starlette request.form() double-copy).
if (process.env.VF_UPLOAD_FIX !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-upload-fix.cjs').install(); } catch (error) { console.error('[vf-custom] vf-upload-fix unavailable', error); } }
// 2026-11-29: double b_roll_image candidate count per search query (7 -> 14 = 42 candidates across 3 queries; knob /data/runtime/vf-image-search-double.json).
if (process.env.VF_IMAGE_SEARCH_DOUBLE !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-image-search-double.cjs').install(); } catch (error) { console.error('[vf-custom] vf-image-search-double unavailable', error); } }
// 2026-11-29: 4 MiB coalesced local fflow GET downloader + 4 MiB media/download stream HWM (companion to vf-upload-fix).
if (process.env.VF_DOWNLOAD_FIX !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-download-fix.cjs').install(); } catch (error) { console.error('[vf-custom] vf-download-fix unavailable', error); } }
// 2026-12-17: Storyblocks MCP search_videos needs content_type footage|motionbackgrounds|templates|all; the bundle sends
// "video" and every Storyblocks search failed (knob /data/runtime/vf-storyblocks-args.json).
if (process.env.VF_STORYBLOCKS_ARGS !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./storyblocks-args.cjs').install(); } catch (error) { console.error('[vf-custom] storyblocks-args unavailable', error); } }
// 2026-12-17 owner: "openai api will ich NUR für bilder nutzen! ... NUR BILDER!": requests to api.openai.com other than
// /v1/images/* (and GET /v1/models*) and every chatgpt.com call are answered locally with 403 (knob /data/runtime/vf-openai-images-only.json).
if (process.env.VF_OPENAI_IMAGES_ONLY !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./openai-images-only.cjs').install(); } catch (error) { console.error('[vf-custom] openai-images-only unavailable', error); } }
export function spawnProxyStats() { return globalThis.__vfSpawnProxy?.stats ?? null; }
// Shared /proc snapshot for the native render memory sampler (proc-scan-cache-install.py).
export const procScanTable = procScan.procScanTable;
export const procScanPss = procScan.procScanPss;
// Job pages rebuild the full job snapshot (DB + ETA) per subscribed job at most this often;
// native default 1000 ms took ~13% of the busy main thread. An explicit env value wins.
process.env.VIDFORGE_PROGRESS_SNAPSHOT_MIN_MS ??= '2000';
// One Home-GPU route for every Frameshift render (alpha overlays + opaque motion), switch homeMotion.
export function installFrameshiftRoute(native) {
  if (!modEnabled('homeMotion') || globalThis.__vfFrameshiftRoute) return globalThis.__vfFrameshiftRoute || null;
  const route = frameshiftRoute.createFrameshiftRoute({ ...native, getConfig: getMotionConfiguration, setOfferable: homeRemote.setOfferable,
    loadOpaque: () => import('./home-graphics/motion-offload/hook.mjs'),
    loadAlpha: () => import('./home-graphics/motion-offload/alpha-hook.mjs') });
  installRunpodBurst();
  return (globalThis.__vfFrameshiftRoute = route);
}
export function installHomeMotionAdmission(native) {
  if (!modEnabled('homeMotion')) return null;
  const queue = homeMotionDispatch.install({...native,remote:homeRemote,
    getSettings:()=>getMotionConfiguration()?.getSettings?.()});
  if (!globalThis.__vfHomeMotionValidation) homeMotionValidation.start({queue,
    enabled:()=>modEnabled('homeMotion')&&getMotionConfiguration()?.getSettings?.()?.homeMotion===true,
    isAborted:id=>native.scheduler.isJobAborted(id)});
  return queue;
}
export function validateHomeMotion(provider, payload, jobId, signal) {
  const native=()=>provider.validateComposition({...payload,signal});
  const validation=globalThis.__vfHomeMotionValidation;
  return validation?validation.run(native,payload,{jobId,signal}):native();
}
// RunPod GPU burst (PC Boost settings burst*): rents one pod while many frameshift renders wait.
export function installRunpodBurst() {
  if (globalThis.__vfBurst) return globalThis.__vfBurst;
  return (globalThis.__vfBurst = runpodBurst.createDefaultBurst({ here: path.join(HERE, 'runpod') }).start());
}
// Finish-first: the further a running video is, the higher its native priority (same switch as finish-first RAM fairness).
// Native RunPod GPU-FFmpeg pool: REST v2, NVENC self-test fix, bounded waiting, queue-driven on/off
// (runpod-pool-install.py, 2026-11-16). Hot knob /data/runtime/vf-runpod-pool.json.
export function installRunpodPool(native) {
  if (globalThis.__vfRunpodPool) return globalThis.__vfRunpodPool;
  const pool = runpodPool.createRunpodPool(native);
  pool.start();
  return (globalThis.__vfRunpodPool = pool);
}
// Long-video cap (long-video-cap-install.py, 2026-11-18): at most N long videos run at once, short ones keep the
// free slots. The queue db handle may not exist yet when the tail hook runs, so poll until it does.
export function installLongVideoCap(native) {
  if (globalThis.__vfLongVideoCap) return globalThis.__vfLongVideoCap;
  const start = () => {
    const db = typeof native.db === 'function' ? native.db() : native.db;
    if (!db || typeof db.prepare !== 'function') return false;
    const cap = longVideoCap.createLongVideoCap({ db, dispatch: native.dispatch });
    cap.start();
    globalThis.__vfLongVideoCap = cap;
    return true;
  };
  let ok = false;
  try { ok = start(); } catch { ok = false; }
  if (!ok) {
    const timer = setInterval(() => { try { if (start()) clearInterval(timer); } catch { /* db not ready */ } }, 1000);
    timer.unref?.();
  }
  return globalThis.__vfLongVideoCap || null;
}
// Pod rescue (pod-rescue-install.py, 2026-11-21): animations queued on the local render lane stay open to free
// RunPod pod slots; Home Motion native recoveries too. The scheduler and pool may not exist yet when the tail hook
// runs, so poll until they do. Hot knob /data/runtime/vf-pod-rescue.json.
export function installPodRescue(deps) {
  if (globalThis.__vfPodRescue) return globalThis.__vfPodRescue;
  const start = () => {
    if (!deps.ready()) return false;
    podRescue.install({ native: deps.native, od: deps.od, scheduler: deps.scheduler() });
    return true;
  };
  let ok = false;
  try { ok = start(); } catch { ok = false; }
  if (!ok) {
    const timer = setInterval(() => { try { if (start()) clearInterval(timer); } catch { /* not ready */ } }, 1000);
    timer.unref?.();
  }
  return globalThis.__vfPodRescue || null;
}
// Oversize chunk split (oversize-chunk-install.py, 2026-11-22): a chunk with more clips than FFlow accepts (HTTP 422
// above 100 segment entries; 43a0317f chunk 185 had 216) is composed in parts and joined. Chunks up to `splitAbove`
// clips, test renders and any error while deciding keep the native renderer. Knob /data/runtime/vf-oversize-chunk.json.
export function wrapOversizeChunk(original, native = {}) {
  if (typeof original !== 'function' || original.__vfOversizeChunk) return original;
  const split = oversizeChunk.createOversizeChunk({ ...native, log: msg => console.log(`[vf-oversize-chunk] ${msg}`) });
  const wrapped = async function vfOversizeChunkRender(args) {
    let big = false;
    try { big = split.shouldSplit(args); } catch { big = false; }
    return big ? split.render(args) : original(args);
  };
  wrapped.__vfOversizeChunk = true;
  globalThis.__vfOversizeChunk = { stats: split.stats, orig: original, version: 1 };
  return wrapped;
}
// Pod overflow (pod-overflow-install.py, 2026-11-22): with the pool on every b-roll trim waited for a pod slot and the
// Home PC got none (34 instead of 357 trims per 10 min). The pod keeps first call; a trim takes the local lane (Home
// claims it there) only while all pod slots are busy and a backlog waits. Knob /data/runtime/vf-pod-overflow.json.
export function wrapPodOverflow(original, native = {}) {
  if (typeof original !== 'function' || original.__vfPodOverflow) return original;
  const ov = podOverflow.createPodOverflow({ ...native, homeStats: () => globalThis.__vfHomeQueue?.stats?.() });
  const wrapped = function vfPodOverflowDxe(e, t, r, o) {
    let local = false;
    try { local = ov.shouldRunLocal({ jobId: e, operation: t, workload: o?.workload }); } catch { local = false; }
    return local ? ov.runLocal(r) : ov.runPod({ operation: t, workload: o?.workload }, r, fn => original(e, t, fn, o));
  };
  wrapped.__vfPodOverflow = true;
  globalThis.__vfPodOverflow = { stats: ov.stats, orig: original, version: 2 };
  return wrapped;
}
// Thumbnail guard (thumbnail-guard-install.py, 2026-11-23): one vision check per finished thumbnail variant for cut-off
// headline text, wrong headline text and clear AI rendering errors; fixes only those (crop shift first, then free
// CLI-proxy edits) and keeps a candidate only when a second check finds fewer defects. Knob /data/runtime/vf-thumbnail-guard.json.
export function createThumbnailGuardHooks(native = {}) {
  const stats = globalThis.__vfThumbGuard?.stats || thumbnailGuard.newStats();
  const guard = thumbnailGuard.createThumbnailGuard({ ...native, stats });
  globalThis.__vfThumbGuard = { stats, run: guard.run, version: 1 };
  return guard;
}
// Render-authorization retry (auth-retry-install.py, 2026-11-20): a segment waits and is dispatched again when the
// app's render authorization is temporarily unavailable, instead of staying "rendering" with nothing queued until
// the whole chunkRender step has ended. Any failure here keeps the native dispatcher.
export function wrapDispatchAuthRetry(original, native = {}) {
  if (typeof original !== 'function' || original.__vfAuthRetry) return original;
  const isAborted = typeof native.isAborted === 'function' ? native.isAborted : undefined;
  const wrapped = authRetry.wrapDispatch(original, { isAborted });
  globalThis.__vfAuthRetry = { stats: wrapped.stats, version: authRetry.VERSION };
  // No text cards (no-card-guard.cjs, 2026-11-30): outside the authorization retry, so every round of the
  // chain goes through it. When nothing is found in any round the video is paused with the app's own
  // pause action (queue-actions.cjs). Any failure here keeps the dispatcher as it was.
  try {
    const guarded = noCardGuard.wrapDispatch(wrapped, { isAborted, pauseJob: jobId => queueActions.pauseJob(jobId) });
    globalThis.__vfNoCard = { stats: guarded.stats, version: noCardGuard.VERSION };
    report('noCardGuard', true);
    return guarded;
  } catch (error) {
    report('noCardGuard', false, String(error?.message || error));
    return wrapped;
  }
}

// Render-authorization retry for whole chunks (chunk-auth-retry-install.py, 2026-11-30): a chunk whose segments
// are done waits and runs its remaining steps again when the app's render authorization is temporarily
// unavailable, instead of being rejected and failing the video when the chunkRender step ends. Nothing about the
// authorization is touched. Any failure here keeps the native chunk worker.
export function wrapChunkAuthRetry(original, native = {}) {
  if (typeof original !== 'function' || original.__vfChunkAuthRetry) return original;
  const patient = typeof native.patient === 'function' ? native.patient : null;
  const wrapped = chunkAuthRetry.wrapChunk(original, { patient });
  globalThis.__vfChunkAuthRetry = { stats: wrapped.stats, version: chunkAuthRetry.VERSION };
  return wrapped;
}

// Cost summary throttle (cost-summary-throttle-install.py, 2026-11-30): the app rebuilds a video's whole cost
// summary after every usage row, which held the API main thread for minutes on a video with a long history.
// The summary is rebuilt at most once per 15 s per video (plus once when a window ends); the finishing step of
// a video still gets a fresh one. Any failure here keeps the native functions.
export function wrapCostSummary(original) {
  if (typeof original !== 'function' || original.__vfCostThrottle) return original;
  const instance = costThrottle.create(original);
  globalThis.__vfCostThrottle = { stats: instance.stats, version: costThrottle.VERSION, finishing: instance.finishing,
    pending: instance.pending, size: instance.size };
  return instance.summary;
}

export function wrapCostFinishing(original) {
  const instance = globalThis.__vfCostThrottle;
  if (typeof original !== 'function' || original.__vfCostFinishing || !instance || typeof instance.finishing !== 'function') return original;
  return instance.finishing(original);
}

// Pause map release (pause-map-release-install.py, 2026-11-30): the app's pause action sweeps a video's waiting
// lane requests but not its waiting 3D map renders, which wait in a serial queue of their own; a video could stay
// in "pausing" for hours (db3aa71f: 114 min), not resumable and holding a video slot. The waiting maps are
// handed back with the app's own function. Any failure here keeps the native pause action.
export function wrapPauseMapRelease(original, native = {}) {
  if (typeof original !== 'function' || original.__vfPauseMapRelease || typeof native.release !== 'function') return original;
  const wrapped = pauseMapRelease.wrapPause(original, { release: native.release });
  globalThis.__vfPauseMapRelease = { stats: wrapped.stats, version: pauseMapRelease.VERSION };
  return wrapped;
}

// Allocation-free data check for LLM streams (sse-data-detector-install.py, 2026-11-30): the app's check ran on
// every chunk of every LLM answer and created a string per character (44 % of 157 MB of new memory per second;
// the API spent a quarter of its time in garbage collection). Same state machine on character codes. Any
// failure here keeps the native function.
export function wrapSseDataDetector(original) {
  if (typeof original !== 'function' || original.__vfSseDataDetector) return original;
  const wrapped = sseDataDetector.wrapFactory(original);
  globalThis.__vfSseDataDetector = { stats: wrapped.stats, version: sseDataDetector.VERSION };
  return wrapped;
}

export function installJobPriority(native) {
  if (!modEnabled('mapAdmission') || globalThis.__vfJobPriority) return globalThis.__vfJobPriority || null;
  const manager = jobPriority.createJobPriority(native);
  manager.start();
  // 2026-11-29: prevent late-stage ffmpegHomeFallback (priority "") from starving Tier-0/1 early-stage audio jobs in ffmpeg lane.
  if (process.env.VF_EARLY_PRIORITY_FIX !== '0') {
    try {
      process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-early-priority-fix.cjs').install({
        getJobs: native.getJobs,
        getLanes: native.getLanes,
        wake: native.wake,
        getMemoryGate: native.getMemoryGate || null,
        setMemoryGate: native.setMemoryGate || null,
        jobPriority: manager,
      });
    } catch (error) { console.error('[vf-custom] vf-early-priority-fix unavailable', error); }
  }
  return (globalThis.__vfJobPriority = manager);
}
export function installMapQueuePriority(native) {
  if (!modEnabled('mapAdmission') || globalThis.__vfMapQueuePriority) return globalThis.__vfMapQueuePriority || null;
  const helper = process.getBuiltinModule('module').createRequire(import.meta.url)('./map-queue-priority.cjs');
  const manager = helper.createMapQueuePriority(native);
  manager.start();
  return (globalThis.__vfMapQueuePriority = manager);
}
export function wrapRenderMemoryGate(original, getState) { return modEnabled('mapAdmission') ? renderMemoryFairness.createRenderMemoryFairness(original, { getState }) : original; }
export function wrapFfmpegAdmissionCheck(original, ...args) { return modEnabled('ffmpegAdmission') ? _wrapFfmpegAdmissionCheck(original, ...args) : original; }
export function installGpuRenderEvents(...args) {
  if (modEnabled('homeMotion')) process.getBuiltinModule('module').createRequire(import.meta.url)('./home-motion-events.cjs').install(args[0]);
  if (modEnabled('gpuEvents')) return _installGpuRenderEvents(...args);
}
const homeQueueEnabled = () => modEnabled('homeQueue') && modEnabled('homeFfmpeg');
export function installHomeAdmission(...args) { if (homeQueueEnabled()) return _installHomeAdmission(...args); }
export function wrapHomeFflowClient(original, ...args) { return homeQueueEnabled() ? _wrapHomeFflowClient(original, ...args) : original; }
export function wrapHomeRamEstimate(original, ...args) { return homeQueueEnabled() ? _wrapHomeRamEstimate(original, ...args) : original; }
export function installHomeLibraryTrim(...args) { if (homeQueueEnabled()) return _installHomeLibraryTrim(...args); }
export function installHomeDirect(...args) {
  if (!homeQueueEnabled()) return undefined;
  const result = _installHomeDirect(...args);
  // vf-custom:small-steps-v1: priority and an own RAM class for the bar detection before a credit render
  // (small-steps.cjs; off until /data/runtime/vf-small-steps.json enables it).
  try {
    process.getBuiltinModule('module').createRequire(import.meta.url)('./small-steps.cjs').install({ scheduler: args[0]?.scheduler });
    report('smallSteps', true);
  } catch (error) { report('smallSteps', false, String(error?.message || error)); }
  return result;
}
export function wrapHomeNormalizeExec(original, ...args) { return homeQueueEnabled() ? _wrapHomeNormalizeExec(original, ...args) : original; }
export function installHomeSiglipStartup(...args) { if (modEnabled('homeSiglip')) return _installHomeSiglipStartup(...args); }
const runtime = {};

export function report(name, ok, detail = '') {
  runtime[name] = ok ? 'ok' : `skipped: ${detail}`;
  if (!ok) console.warn(`[vf-custom] hook ${name} skipped: ${detail}`);
}

function buildReport() {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, 'hooks-build.json'), 'utf8')); } catch { return null; }
}

// ---- scheduler / FFlow hooks (wrapped stock functions call these) ----
const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
// A graphics render running on the Home PC keeps its native lease but uses no server CPU.
export function homeRemoteActive(resource) { return homeRemote.active(resource); }
export function laneSize(lane, size) {
  if (lane === 'render' && Number.isFinite(size)) return size + homeRemote.total();
  if (!modEnabled('serverBoost')) return size;
  if (!Number.isFinite(size)) return size;
  if (lane === 'ffmpeg') return Math.max(size, num(globalThis.__vfPcFfmpegLimit)) + num(globalThis.__vfPcBoostFfmpegExtra);
  if (lane === 'clipvault' && num(globalThis.__vfPcClipvaultLimit) > 0) return Math.max(size, num(globalThis.__vfPcClipvaultLimit));
  return size;
}
export function workerTarget(value) {
  if (!modEnabled('serverBoost')) return value;
  return num(value) + num(globalThis.__vfPcBoostFfmpegExtra);
}
export function engineLimits(limits) {
  if (!modEnabled('serverBoost')) return limits;
  const boost = num(globalThis.__vfPcFfmpegLimit);
  if (!limits || typeof limits !== 'object' || boost <= 0) return limits;
  return { ...limits, ffmpeg: Math.max(num(limits.ffmpeg), boost) };
}

// ---- SigLIP on the home-PC GPU ----
// The stock SigLIP client is wrapped: POST /embed is ranked on the PC (identical model, revision,
// text preprocessing and multi-query scoring) and answered as a finished task; anything the PC
// cannot take goes to the stock engine unchanged.
const SIGLIP_MODEL = 'google/siglip2-base-patch16-384';
const SIGLIP_REVISION = 'f775b65a79762255128c981547af89addcfe0f88';
let siglipPausedUntil = 0;
const siglipStats = { pc: 0, server: 0, fallback: 0, lastSkip: null, lastError: null };
const skip = reason => { siglipStats.lastSkip = reason; return null; };
const serverTextMode = () => (/^(1|true|yes|on)$/i.test(String(process.env.VIDFORGE_SIGLIP_LEGACY_TEXT || '').trim()) ? 'legacy' : 'siglip2');

async function readLimited(response, maxBytes, signal) {
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const size = Number(response.headers.get('content-length'));
  if (size > maxBytes) throw new Error('too large');
  let total = 0; const parts = [];
  for await (const part of response.body) {
    signal?.throwIfAborted();
    total += part.byteLength;
    if (total > maxBytes) throw new Error('transfer limit');
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts, total);
}

async function pcRank(body, fflow) {
  if (!modEnabled('homeSiglip')) return null;
  if (Date.now() < siglipPausedUntil) return null;
  let config, token;
  try {
    config = JSON.parse(fs.readFileSync(process.env.VF_PC_BOOST_CONFIG || '/data/runtime/pc-boost.json', 'utf8'));
    if (config.enabled !== true || config.siglipEnabled !== true) return skip('disabled');
    token = fs.readFileSync(process.env.VF_PC_BOOST_TOKEN_FILE || '/data/runtime/pc-boost-token', 'utf8').trim();
    if (token.length < 16) return skip('no token');
  } catch { return skip('no config'); }
  const url = (process.env.VF_PC_BOOST_SIGLIP_URL || 'http://10.0.3.1:18194').replace(/\/$/, '');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const signal = controller.signal;
  try {
    const health = JSON.parse((await readLimited(await fetch(url + '/health', { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }), 16384)).toString());
    const mode = serverTextMode();
    if (!health.ready || health.model_id !== SIGLIP_MODEL || health.model_revision !== SIGLIP_REVISION
      || !Array.isArray(health.text_modes) || !health.text_modes.includes(mode) || health.multi_query !== true) return skip('pc model/version mismatch');
    const transfer = readTransferRuntime().limits;
    const imageLimit = transfer.siglipMaxImageMb * 1024 * 1024;
    const bodyLimit = Math.max(45, transfer.siglipMaxImageMb) * 1024 * 1024;
    const workerImageLimit = health.transferLimits?.siglipMaxImageMb ?? 20;
    if (!Number.isSafeInteger(workerImageLimit) || workerImageLimit < transfer.siglipMaxImageMb) return skip('pc image limits pending');
    if (Number(health.active_tasks || 0) >= Math.max(1, Math.min(25, Number(config.siglipConcurrency) || 1))) return skip('pc busy');
    const trusted = fflow?.baseUrl ? new URL(fflow.baseUrl()) : null;
    const candidates = []; let totalBytes = 0;
    for (const candidate of body.candidates) {
      if (typeof candidate?.image_url !== 'string') return skip('candidate without image_url');
      const target = new URL(candidate.image_url);
      const imageHeaders = { 'User-Agent': 'vidforge-siglip-engine/1.0' };
      if (trusted && target.origin === trusted.origin && target.pathname.startsWith('/v1/download/') && fflow.authHeaders) Object.assign(imageHeaders, fflow.authHeaders());
      const response = await fetch(candidate.image_url, { headers: imageHeaders, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
      const type = response.headers.get('content-type');
      if (type && !type.toLowerCase().startsWith('image/')) throw new Error('image type');
      const bytes = await readLimited(response, imageLimit, signal);
      totalBytes += bytes.length;
      if (totalBytes > bodyLimit) throw new Error('request too large');
      candidates.push({ id: candidate.id, image_base64: bytes.toString('base64'), metadata: candidate.metadata || {} });
    }
    const request = { query: body.query, candidates, text_mode: mode };
    for (const key of ['queries', 'negative_queries', 'negative_weight']) if (body[key] !== undefined) request[key] = body[key];
    const response = await fetch(url + '/rank', { method: 'POST', headers, body: JSON.stringify(request), signal });
    const result = JSON.parse((await readLimited(response, 2 * 1024 * 1024, signal)).toString());
    const expected = new Set(body.candidates.map(c => c.id));
    if (result.status !== 'completed' || !Array.isArray(result.results) || result.results.length !== expected.size) throw new Error('incomplete: ' + JSON.stringify(result).slice(0, 200));
    for (const item of result.results) {
      if (!expected.delete(item.id) || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.error) throw new Error('invalid');
    }
    return result;
  } catch (error) {
    siglipPausedUntil = Date.now() + 3000;
    siglipStats.fallback += 1;
    siglipStats.lastError = String(error?.message || error).slice(0, 300);
    return null;
  } finally { clearTimeout(timer); }
}

export function wrapSiglip(client, fflow) {
  if (!client || typeof client.request !== 'function' || client.__vfcSiglip) return false;
  const original = client.request.bind(client);
  const finished = new Map();
  client.request = async function (pathname, options = {}) {
    if (pathname === '/embed' && String(options?.method || '').toUpperCase() === 'POST' && Array.isArray(options?.body?.candidates)) {
      const result = await pcRank(options.body, fflow).catch(() => null);
      if (result) {
        const id = 'vfpc-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        finished.set(id, result);
        setTimeout(() => finished.delete(id), 600000).unref?.();
        siglipStats.pc += 1;
        return { task_id: id, status: 'queued' };
      }
      siglipStats.server += 1;
    }
    const match = /^\/embed\/(vfpc-[a-z0-9]+)$/.exec(String(pathname));
    if (match && finished.has(match[1])) return finished.get(match[1]);
    return original(pathname, options);
  };
  client.__vfcSiglip = true;
  client.__vfNativeSiglipRequest = original;
  return true;
}

// Stock clients are created lazily; install as soon as both exist.
export function installSiglip(getClient, getFflow) {
  if (!modEnabled('homeSiglip')) return;
  const tick = () => {
    try {
      const client = getClient();
      if (client && wrapSiglip(client, getFflow())) { report('siglipPc', true); clearInterval(timer); }
    } catch {}
  };
  const timer = setInterval(tick, 2000);
  timer.unref?.();
  tick();
}

// ---- Fork storm guard -----------------------------------------------------------------------------
// The server process is several GB; every child_process.spawn forks it and blocks the event loop for
// ~10-20 ms. Contact sheets spawned 1 `ffmpeg -version` probe + 9 single-frame ffmpeg runs each, with no
// limit, so b-roll scoring could starve the loop: the HTTP server stopped accepting and keep-alive
// sockets to the engines went stale ("fflow POST /v1/render: fetch failed").
//  - the ffmpeg probe is cached while it says yes
//  - one ffmpeg run extracts all frames of a sheet (bit-identical to single runs; single runs as fallback)
//  - at most SHEET_LIMIT sheet/frame-set extractions run at once
// 25.11.2026 6 -> 16 (owner: "Wieso wartet da was 30min"): with ffmpeg CPU-starved (frame run 2.5 s median) the 6 slots
// were saturated, 380 sheets queued FIFO and every b-roll verdict waited 15-30 min after its trims (3 sheets in a row).
// Spawns now go through spawn-proxy.cjs, so the fork cost this cap guarded against no longer hits the API thread.
const SHEET_LIMIT = 16;
export const sheetStats = { batched: 0, fallback: 0, waits: 0 };
export function installSheetBatch(options) {
  if (!modEnabled('sheetBatch')) return;
  const { getSheet, setSheet, getProbe, setProbe, getFrames, setFrames, run, times, width, height } = options;
  let active = 0;
  const queue = [];
  const acquire = () => active < SHEET_LIMIT ? (active += 1, Promise.resolve()) : new Promise(resolve => { sheetStats.waits += 1; queue.push(resolve); });
  const release = () => { const next = queue.shift(); if (next) next(); else active -= 1; };
  const gated = fn => async function (...args) { await acquire(); try { return await fn.apply(this, args); } finally { release(); } };

  const probe = getProbe();
  let probeOk = 0;
  setProbe(async function (...args) {
    if (Date.now() - probeOk < 600000) return true;
    const ok = await probe.apply(this, args);
    if (ok) probeOk = Date.now();
    return ok;
  });

  const sheet = gated(getSheet());
  setSheet(async function (source, durationSec, options = {}) {
    if (options.extractFrame || options.runFfmpeg) return sheet.call(this, source, durationSec, options);
    const stamps = times(durationSec);
    const filter = `scale=${width()}:${height()}:force_original_aspect_ratio=decrease,pad=${width()}:${height()}:(ow-iw)/2:(oh-ih)/2:color=black`;
    const dir = path.join(os.tmpdir(), 'vidforge-contact-sheets', `batch-${crypto.randomUUID()}`);
    let batch = null;
    const runBatch = async () => {
      fs.mkdirSync(dir, { recursive: true });
      const args = [];
      for (const ts of stamps) args.push('-ss', Number(ts).toFixed(3), '-i', source);
      stamps.forEach((_, k) => args.push('-map', `${k}:v:0`, '-frames:v', '1', '-vf', filter, '-q:v', '4', path.join(dir, `b-${k}.jpg`)));
      await run(args);
    };
    const extractFrame = async ({ timestampSec, outputPath, index }) => {
      batch ||= runBatch().then(() => { sheetStats.batched += 1; return true; }, () => { sheetStats.fallback += 1; return false; });
      if (await batch) {
        try {
          const file = path.join(dir, `b-${index}.jpg`);
          if (fs.statSync(file).size > 0) { fs.copyFileSync(file, outputPath); return; }
        } catch {}
      }
      await run(['-ss', Number(timestampSec).toFixed(3), '-i', source, '-frames:v', '1', '-vf', filter, '-q:v', '4', outputPath]);
    };
    try { return await sheet.call(this, source, durationSec, { ...options, extractFrame }); }
    finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });
  if (getFrames && setFrames) setFrames(gated(getFrames()));
  report('sheetBatch', true);
}

// ---- Engine clients retry pure connection failures ----------------------------------------------
// A stale keep-alive socket (or a reset/refused connect) surfaces as "fetch failed" and used to fail the
// whole chunk. HTTP errors and timeouts are not retried.
const NET_ERROR = /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|other side closed|socket hang up|UND_ERR_SOCKET/i;
export const engineRetryStats = { retried: {}, recovered: {}, gaveUp: {} };
function wrapEngineClient(client, name) {
  if (!client || typeof client.request !== 'function' || client.__vfRetry) return Boolean(client?.__vfRetry);
  const original = client.request;
  client.request = async function (pathName, options) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await original.call(this, pathName, options);
        if (attempt > 0) engineRetryStats.recovered[name] = (engineRetryStats.recovered[name] || 0) + 1;
        return result;
      } catch (error) {
        const network = !error?.status && NET_ERROR.test(String(error?.message || ''));
        if (!network || attempt >= 2 || options?.binary === 'stream') {
          if (network && attempt > 0) engineRetryStats.gaveUp[name] = (engineRetryStats.gaveUp[name] || 0) + 1;
          throw error;
        }
        engineRetryStats.retried[name] = (engineRetryStats.retried[name] || 0) + 1;
        await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 250 : 1000));
      }
    }
  };
  client.__vfRetry = true;
  // A transient Home-fallback admission failure inside FFlow is resubmitted, never fails the chunk.
  if (name === 'fflow') {
    client.request = fflowResubmit.createResubmitter(client.request);
    fflowSubmitDeadline.install(client);
  }
  return true;
}
export function installEngineRetry(clients) {
  if (!modEnabled('engineRetry')) return;
  const tick = () => {
    let done = 0;
    for (const [name, get] of clients) { try { if (wrapEngineClient(get(), name)) done += 1; } catch {} }
    if (done === clients.length) { report('engineRetry', true); clearInterval(timer); }
  };
  const timer = setInterval(tick, 2000);
  timer.unref?.();
  tick();
}

// ---- Segment fallbacks ----
// Stock (2026.10.08): custom_animation -> infographic_2d -> safe_visual. The rules are in
// segment-fallbacks.cjs: a failed custom animation becomes a b-roll image first, and since 2026-11-30 a
// b-roll video clip is tried right before safe_visual (the text card), which stays the very last resort.
export function patchFallbacks(map, options = segmentFallbacks.readKnob()) {
  return segmentFallbacks.patchFallbacks(map, options);
}
// The map is created by a lazy module initializer, so it is replaced as soon as it exists.
const patchedMaps = new WeakSet();
export function installFallbacks(get, set) {
  if (!modEnabled('fallbacks')) return;
  const tick = () => {
    try {
      const map = get();
      if (!map || patchedMaps.has(map)) return;
      const next = patchFallbacks(map);
      if (!next) return;
      patchedMaps.add(next);
      set(next);
      report('fallbacks', true);
      clearInterval(timer);
    } catch (error) { report('fallbacks', false, String(error?.message || error)); }
  };
  const timer = setInterval(tick, 1000);
  timer.unref?.();
  tick();
}

// ---- Max active videos (old VidForge behaviour: only N videos run at once, the rest waits) ----
const CUSTOM_DEFAULTS = Object.freeze({ maxActiveVideos: 15, surplusAttempts: 5, surplusIgnoreBreaker: true, surplusFirst: true, autoRetryFailed: 3, surplusRetryMinSec: 10, surplusRetryMaxSec: 20, surplusInsertEfforts: Object.freeze(['low', 'medium', 'high']) });
let customSettings = { ...CUSTOM_DEFAULTS };
let settingsDb = null;
function loadCustomSettings(db) {
  settingsDb = db;
  try {
    const row = db.prepare("SELECT value_json FROM app_settings WHERE key = 'vf_custom'").get();
    if (row) customSettings = { ...CUSTOM_DEFAULTS, ...validateCustom(JSON.parse(row.value_json)) };
  } catch {}
  globalThis.__vfMaxActiveVideos = maxActiveVideos;
}
function validateCustom(patch) {
  const next = {};
  if (patch && Object.hasOwn(patch, 'surplusAttempts')) {
    const v = patch.surplusAttempts;
    if (!Number.isInteger(v) || v < 1 || v > 10) throw Object.assign(new Error('surplusAttempts must be a whole number from 1 to 10.'), { status: 400 });
    next.surplusAttempts = v;
  }
  if (patch && Object.hasOwn(patch, 'surplusIgnoreBreaker')) {
    if (typeof patch.surplusIgnoreBreaker !== 'boolean') throw Object.assign(new Error('surplusIgnoreBreaker must be true or false.'), { status: 400 });
    next.surplusIgnoreBreaker = patch.surplusIgnoreBreaker;
  }
  if (patch && Object.hasOwn(patch, 'surplusFirst')) {
    if (typeof patch.surplusFirst !== 'boolean') throw Object.assign(new Error('surplusFirst must be true or false.'), { status: 400 });
    next.surplusFirst = patch.surplusFirst;
  }
  if (patch && Object.hasOwn(patch, 'surplusInsertEfforts')) {
    const raw = patch.surplusInsertEfforts;
    const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(',')).map(v => String(v).trim().toLowerCase()).filter(Boolean);
    const allowed = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    if (!list.length || list.length > 5 || list.some(v => !allowed.has(v))) throw Object.assign(new Error('surplusInsertEfforts must be 1 to 5 of: none, minimal, low, medium, high, xhigh, max (comma separated).'), { status: 400 });
    next.surplusInsertEfforts = list;
  }
  for (const k of ['surplusRetryMinSec', 'surplusRetryMaxSec']) {
    if (patch && Object.hasOwn(patch, k)) {
      const v = patch[k];
      // 25.11. owner: "Verkürze die random pause ... auf 0.5-1 sekunde" -> tenths of a second allowed (was whole seconds)
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 120) throw Object.assign(new Error(`${k} must be a number of seconds from 0 to 120 (0.1 steps).`), { status: 400 });
      next[k] = Math.round(v * 10) / 10;
    }
  }
  if (patch && Object.hasOwn(patch, 'autoRetryFailed')) {
    const v = patch.autoRetryFailed;
    if (!Number.isInteger(v) || v < 0 || v > 10) throw Object.assign(new Error('autoRetryFailed must be a whole number from 0 to 10.'), { status: 400 });
    next.autoRetryFailed = v;
  }
  if (patch && Object.hasOwn(patch, 'maxActiveVideos')) {
    const v = patch.maxActiveVideos;
    if (!Number.isInteger(v) || v < 1 || v > 200) throw Object.assign(new Error('maxActiveVideos must be a whole number from 1 to 200.'), { status: 400 });
    next.maxActiveVideos = v;
  }
  return next;
}
export function maxActiveVideos() { return modEnabled('queueLimit') ? customSettings.maxActiveVideos : 1000000; }
// ---- Surplus retries (old VidForge: Surplus is retried, not skipped after a few 503s) ----
const isSurplus = spec => (spec && typeof spec === 'object' ? spec.provider : spec) === 'surplus';
const SURPLUS_TEMPORARY_MARKET_CODES = new Set(['minimum_discount_not_met', 'no_sellers', 'no_healthy_sellers', 'no_available_sellers']);
export function shouldStopSurplusRetry(spec, error, hardHttpStop, stockRetryable) {
  const stockStop = hardHttpStop || !stockRetryable;
  if (!stockStop || !modEnabled('surplusRetry') || !isSurplus(spec)) return stockStop;
  const status = Number(/^http_(\d+)$/.exec(String(error?.code || ''))?.[1] || error?.detail?.status || 0);
  if (status !== 404 || error?.noRetry || error?.pauseRun) return stockStop;
  const body = error?.detail?.body;
  let code = null;
  if (body && typeof body === 'object') code = body.error?.code;
  else if (typeof body === 'string') {
    try { code = JSON.parse(body)?.error?.code; } catch {
      // Native HTTP errors truncate bodies at 500 chars, often inside message.
      // Only accept a code in the leading error object, never message contents.
      code = /^\s*\{\s*"error"\s*:\s*\{\s*(?:"type"\s*:\s*"[^"\\]*"\s*,\s*)?"code"\s*:\s*"([^"\\]+)"/.exec(body)?.[1];
    }
  }
  return SURPLUS_TEMPORARY_MARKET_CODES.has(code) ? false : stockStop;
}
export function llmAttempts(spec, stock) {
  if (!modEnabled('surplusRetry')) return stock;
  return isSurplus(spec) ? Math.max(Number(stock) || 1, customSettings.surplusAttempts) : stock;
}
// Pause before the next Surplus attempt: a random value inside the configured window, or the
// provider's own Retry-After when that is longer (stock caps it at 60 s). Other providers keep stock.
export function retryDelay(spec, stockMs, error) {
  if (!modEnabled('surplusRetry')) return stockMs;
  if (!isSurplus(spec)) return stockMs;
  const min = customSettings.surplusRetryMinSec * 1000;
  const max = Math.max(min, customSettings.surplusRetryMaxSec * 1000);
  const ours = Math.round(min + Math.random() * (max - min));
  return error?.detail?.retryAfter ? Math.max(ours, Number(stockMs) || 0) : ours;
}
export function breakerAllows(spec, stockAllows) {
  if (!modEnabled('surplusRetry')) return stockAllows;
  return stockAllows || (isSurplus(spec) && customSettings.surplusIgnoreBreaker === true);
}
export function surplusOutputBudget(spec, role, pipeline, budget) {
  if (!modEnabled('surplusRouting')) return budget;
  if (spec?.provider !== 'surplus' || spec.model !== 'deepseek-v4.1-flash' ||
      spec.modelOverridden !== true || spec.effort !== 'high' || pipeline !== 'vision') return budget;
  if (role !== 'brollSegmentScorerFrames' && role !== 'imageScorerCliProxy') return budget;
  // High reasoning exhausted the native 16K default without producing the final JSON.
  if (Number(budget) !== 16384) return budget;
  const stats = surplusOutputBudget.stats ||= { preparedRequests: 0 };
  stats.preparedRequests += 1;
  stats.lastAt = new Date().toISOString();
  stats.lastRole = role;
  stats.fromTokens = 16384;
  stats.toTokens = 65536;
  return 65536;
}
// Text/vision chains with a fixed route put cli-proxy first; move Surplus to the front instead
// (keeps the route's effort). Routes whose built-in chain has no Surplus at all (frame/image
// scorers, overlay locators: cli-proxy -> OpenRouter) get a Surplus leg in front, using the
// Surplus model from Settings -> Routing. Explicit saved provider order always wins.
// User pins, video inputs and the special scorers on their own models stay untouched.
const SURPLUS_INSERT_SKIP = new Set(['brollSegmentScorer', 'brollSegmentScorerAntigravity', 'imageScorer', 'assetPartLocator', 'thumbnailBlueprintAnalyzer', 'thumbnailValidator']);
let routingModelsCache = { at: 0, value: null };
function routingSettings() {
  if (Date.now() - routingModelsCache.at > 30000) {
    let value = null;
    try { value = JSON.parse(settingsDb.prepare("SELECT value_json FROM app_settings WHERE key = 'general'").get()?.value_json || '{}'); } catch {}
    routingModelsCache = { at: Date.now(), value };
  }
  return routingModelsCache.value;
}
function surplusRouting(pipeline) {
  const entry = routingSettings()?.routingModels?.[pipeline === 'vision' ? 'vision' : 'scripts']?.surplus;
  return entry && typeof entry === 'object' ? entry : null;
}
function withSurplusVisionFallback(chain, pipeline) {
  const routing = surplusRouting(pipeline);
  if (pipeline !== 'vision' || routing?.model !== 'deepseek-v4.1-flash') return chain;
  const primary = chain.filter(leg => isSurplus(leg) && leg.model === 'deepseek-v4.1-flash');
  if (!primary.length) return chain;
  const effort = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(routing.effort) ? routing.effort : null;
  const seen = new Set();
  const normalized = chain.flatMap(leg => {
    if (!isSurplus(leg) || leg.model !== 'deepseek-v4.1-flash' || !effort) return [leg];
    const key = `${leg.id || leg.provider}\0${effort}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...leg, effort, effortOverridden: true }];
  });
  if (normalized.some(leg => isSurplus(leg) && leg.model === 'gpt-5.6-luna')) return normalized;
  const last = normalized.findLastIndex(leg => isSurplus(leg) && leg.model === 'deepseek-v4.1-flash');
  // Keep Luna's old scorer ladder (or its medium native default), not DeepSeek's selected effort.
  const fallback = primary.map(leg => ({ ...leg, model: 'gpt-5.6-luna', modelOverridden: true,
    ...(effort && primary.length === 1 ? { effort: 'medium', effortOverridden: true } : {}) }));
  return [...normalized.slice(0, last + 1), ...fallback, ...normalized.slice(last + 1)];
}
function orderConfiguredChain(chain, route, pipeline) {
  if (!['vision', 'scripts', 'packaging'].includes(pipeline) || SURPLUS_INSERT_SKIP.has(route)) return chain;
  chain = withSurplusVisionFallback(chain, pipeline);
  const settings = routingSettings();
  const order = settings?.routingOrder?.[pipeline];
  if (!Array.isArray(order) || !order.length || order.some(id => typeof id !== 'string')) return chain;
  const result = [...chain];
  const wellflow = settings?.routingModels?.vision?.wellflow;
  // Native frame/image scorer chains omit Wellflow. Add only the explicitly configured leg;
  // credential checks, cancellation, retries and fallback remain in the native chat loop.
  if (pipeline === 'vision' && order.includes('wellflow') && !result.some(leg => leg?.provider === 'wellflow') &&
      typeof wellflow?.model === 'string' && wellflow.model.trim()) {
    result.push({ provider: 'wellflow', id: 'wellflow', model: wellflow.model,
      modelOverridden: true, effort: wellflow.effort || 'medium',
      effortOverridden: true });
  }
  const rank = leg => {
    const at = order.indexOf(leg?.id || (leg?.provider === 'cli-proxy' ? 'cliProxy' : leg?.provider));
    return at < 0 ? order.length : at;
  };
  return result.sort((a, b) => rank(a) - rank(b));
}
export const surplusFirstStats = { moved: 0, kept: 0, inserted: 0 };
// DeepSeek legs get one more round on the configured Surplus key before the Luna fallback
// (surplus-model-keys.cjs); applied to every chain that passes this hook, scorer routes included.
// 10.12.2026 (owner: "Die 3d calls ... auf cli proxy stellen ... 6.2 terra ... medium oder 6.1"): the 3D roles run in the
// stock route threeDScenes. When its configured order starts with cliProxy, the cli-proxy leg the stock put first stays
// first; Surplus-first and the free key legs apply only to the rest of the chain (they used to push Surplus in front).
const THREE_D_ROUTES = new Set(['threeDWorldPlanner', 'threeDSceneWriter', 'threeDStyleAnalyzer']);
export const threeDCliFirstStats = { kept: 0, keptCapped: 0 };
function threeDCliFirst(chain, route) {
  if (!Array.isArray(chain) || chain.length < 2 || chain[0]?.provider !== 'cli-proxy') return false;
  const settings = routingSettings();
  if (settings?.routingOrder?.threeDScenes?.[0] !== 'cliProxy') return false;
  if (route) return THREE_D_ROUTES.has(route);
  // effort-capped chains reach surplusKeyRound without the route: recognise the configured 3D model on the lead leg
  const model = settings?.routingModels?.threeDScenes?.cliProxy?.model;
  return typeof model === 'string' && model !== '' && chain[0].model === model;
}
export function surplusFirst(chain, route, video, pipeline) {
  if (threeDCliFirst(chain, route)) {
    threeDCliFirstStats.kept += 1;
    return [chain[0], ...surplusModelKeys.withConfiguredKeyRound(surplusFirstChain(chain.slice(1), route, video, pipeline), { pipeline: pipeline || null })];
  }
  // 25.11. v7: the pipeline decides whether a DeepSeek-first chain gets the 1017 vision leg (only 'vision')
  return surplusModelKeys.withConfiguredKeyRound(surplusFirstChain(chain, route, video, pipeline), { pipeline: pipeline || null });
}
// 24.11. (owner: "schau was wir dort eingebaut haben und bau das wieder ein"): routes with a fast-mode effort cap take
// the stock pin branch and never reached surplusFirst, so their chains (titleMatcher, overlayPlanner, imageQueryAgent,
// ... ~98 % of the Luna text calls) got neither DeepSeek 1017 nor the key 3/4/5 legs. The capped chain stays as the
// stock built it; only the extra key legs go in front (same as every other chain).
export function surplusKeyRound(chain) {
  if (!modEnabled('surplusRouting')) return chain;
  try {
    if (threeDCliFirst(chain, null)) { threeDCliFirstStats.keptCapped += 1; return [chain[0], ...surplusModelKeys.withConfiguredKeyRound(chain.slice(1))]; }
    return surplusModelKeys.withConfiguredKeyRound(chain);
  } catch { return chain; }
}
// 25.11. (owner: "Die ki rechenstufe kannst aber ruhig erhöhen dadurch steigt auch qualität"): the fast preset caps the
// LLM effort per route (llm.effortCaps, mostly low/medium). Knob /data/runtime/vf-effort-cap-raise.json
// {"enabled":true,"steps":1} lifts each cap by `steps` (low -> medium -> high; high stays, caps only know these three).
// Missing/invalid file or enabled false = stock caps. Read at most every 5 s.
const EFFORT_CAP_FILE = '/data/runtime/vf-effort-cap-raise.json';
const EFFORT_LEVELS = ['low', 'medium', 'high'];
let effortCapKnob = { at: -Infinity, enabled: false, steps: 0 };
export function raiseEffortCap(cap) {
  try {
    const now = Date.now();
    if (now - effortCapKnob.at >= 5000) {
      let k = { enabled: false, steps: 0 };
      try { const raw = JSON.parse(fs.readFileSync(EFFORT_CAP_FILE, 'utf8')); k = { enabled: raw?.enabled === true, steps: Number.isInteger(raw?.steps) ? Math.max(0, Math.min(2, raw.steps)) : 1 }; } catch {}
      effortCapKnob = { at: now, ...k };
    }
    const i = EFFORT_LEVELS.indexOf(cap);
    if (!effortCapKnob.enabled || i < 0) return cap;
    return EFFORT_LEVELS[Math.min(EFFORT_LEVELS.length - 1, i + effortCapKnob.steps)];
  } catch { return cap; }
}
function surplusFirstChain(chain, route, video, pipeline) {
  if (!modEnabled('surplusRouting')) return chain;
  try {
    if (customSettings.surplusFirst !== true || video || !Array.isArray(chain) || chain.length < 1) return chain;
    const at = chain.findIndex(isSurplus);
    if (at < 0) {
      if (SURPLUS_INSERT_SKIP.has(route) || chain.some(s => s?.provider === 'openaiChatgpt' && chain.length === 1)) return chain;
      const routing = surplusRouting(pipeline);
      const efforts = customSettings.surplusInsertEfforts?.length ? customSettings.surplusInsertEfforts : [routing?.effort || chain[0]?.effort || 'medium'];
      const legs = efforts.map(effort => ({
        provider: 'surplus', id: 'surplus', model: routing?.model || 'gpt-5.6-luna', effort, effortOverridden: true,
        ...(routing?.model ? { modelOverridden: true } : {}),
      }));
      surplusFirstStats.inserted += 1;
      return orderConfiguredChain([...legs, ...chain], route, pipeline);
    }
    if (at === 0) { surplusFirstStats.kept += 1; return orderConfiguredChain(chain, route, pipeline); }
    const lead = chain[0];
    const leg = { ...chain[at] };
    if (lead?.effort && !leg.modelOverridden) leg.effort = lead.effort;
    surplusFirstStats.moved += 1;
    return orderConfiguredChain([leg, ...chain.slice(0, at), ...chain.slice(at + 1)], route, pipeline);
  } catch { return chain; }
}
// The Surplus market check shares one cached promise between all Surplus calls. When that fetch
// never settles, every Surplus call (and every b-roll step holding an llm slot around it) waits
// forever. Bound it: after 20 s drop the stuck entry and fail open, exactly like stock does on errors.
const MARKET_TIMEOUT_MS = 20000;
const MARKET_RETRY_MS = 15000;
export const marketGuardStats = { timeouts: 0, lastAt: null };
export function wrapMarketCheck(original, getCache) {
  if (!modEnabled('marketGuard')) return original;
  const flights = new Map();
  const backoffs = new Map();
  const guarded = function (opts) {
    const model = opts?.model ?? 'gpt-5.6-luna';
    const backoff = backoffs.get(model);
    if (backoff && backoff.until > Date.now()) return Promise.resolve(backoff.value);
    backoffs.delete(model);
    if (flights.has(model)) return flights.get(model);
    let nativeEntry = null;
    const call = Promise.resolve().then(() => {
      const result = original.apply(this, arguments);
      try { nativeEntry = getCache()?.get(model); } catch {}
      return result;
    });
    let timer = null;
    const limit = new Promise(resolve => {
      timer = setTimeout(() => {
        marketGuardStats.timeouts += 1;
        marketGuardStats.lastAt = new Date().toISOString();
        const value = { eligible: true, reason: 'market_unavailable_fail_open', price: null, errorCode: 'vf_custom_timeout' };
        let superseded = false;
        try {
          const cache = getCache();
          const current = cache?.get(model);
          superseded = current != null && current !== nativeEntry;
          if (current === nativeEntry && current?.promise) cache.delete(model);
        } catch {}
        if (!superseded) backoffs.set(model, { until: Date.now() + MARKET_RETRY_MS, value });
        console.warn('[vf-custom] Surplus market check timed out; allowing Surplus (fail-open)');
        resolve(value);
      }, MARKET_TIMEOUT_MS);
      timer.unref?.();
    });
    const flight = Promise.race([call, limit]).finally(() => {
      clearTimeout(timer);
      if (flights.get(model) === flight) flights.delete(model);
    });
    flights.set(model, flight);
    return flight;
  };
  Object.defineProperties(guarded, {
    originalMarketCheck: { value: original },
    marketGuardVersion: { value: 'singleflight-v2' },
  });
  return guarded;
}

// A chunk composition sometimes finds one of its freshly staged inputs (e.g. inputs/hit_<uuid>.wav)
// already gone when FFlow starts. Re-stage and resubmit the composition instead of failing the chunk.
const STAGED_MISSING = /Source file not found: inputs\//;
export const restageStats = { retried: 0, recovered: 0, last: null };
export function wrapComposition(original) {
  if (!modEnabled('restage')) return original;
  return async function (args) {
    let current = args;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await original.call(this, current);
        if (attempt > 0) restageStats.recovered += 1;
        return result;
      } catch (error) {
        if (attempt >= 2 || !STAGED_MISSING.test(String(error?.message || error))) throw error;
        restageStats.retried += 1;
        restageStats.last = { chunk: current?.chunkId || null, error: String(error?.message || error).slice(0, 200), at: new Date().toISOString() };
        console.warn(`[vf-custom] chunk ${current?.chunkId || '?'}: staged input vanished; re-staging and resubmitting (${attempt + 1}/2)`);
        const checkpoint = current?.checkpoint;
        current = { ...current, checkpoint: checkpoint && { ...checkpoint, remoteTask: null } };
      }
    }
  };
}

// ---- Auto retry: a failed video is retried (stock "Retry", resumes saved work) before it stays failed ----
export const autoRetryStats = { retried: 0, last: null };
let retryJob = null;
let retryTimer = null;
const RETRY_DELAY_MS = 90 * 1000;
const RETRY_WINDOW_MS = 6 * 3600 * 1000;
function retryCounts() {
  try { return JSON.parse(settingsDb.prepare("SELECT value_json FROM app_settings WHERE key = 'vf_custom_autoretry'").get()?.value_json || '{}') || {}; }
  catch { return {}; }
}
function saveRetryCounts(counts) {
  const live = new Set(settingsDb.prepare("SELECT id FROM queue_jobs WHERE status IN ('queued','running','pausing','paused','failed')").all().map(r => r.id));
  const kept = Object.fromEntries(Object.entries(counts).filter(([id]) => live.has(id)));
  settingsDb.prepare("INSERT INTO app_settings (key, value_json) VALUES ('vf_custom_autoretry', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json").run(JSON.stringify(kept));
}
async function autoRetryTick() {
  if (!modEnabled('autoRetry')) return;
  const limit = customSettings.autoRetryFailed;
  if (!retryJob || !settingsDb || !(limit > 0)) return;
  const since = new Date(Date.now() - RETRY_WINDOW_MS).toISOString();
  const rows = settingsDb.prepare("SELECT id, updated_at FROM queue_jobs WHERE status = 'failed' AND updated_at >= ? ORDER BY updated_at ASC").all(since);
  if (!rows.length) return;
  const counts = retryCounts();
  for (const row of rows) {
    const used = Number(counts[row.id]) || 0;
    if (used >= limit) continue;
    if (Date.now() - Date.parse(row.updated_at) < RETRY_DELAY_MS) continue;
    counts[row.id] = used + 1;
    saveRetryCounts(counts);
    try {
      const result = await retryJob(row.id);
      if (result?.ok === false) throw new Error(result.error || `status ${result.status}`);
      autoRetryStats.retried += 1;
      autoRetryStats.last = { job: row.id, attempt: used + 1, of: limit, at: new Date().toISOString() };
      console.log(`[vf-custom] auto retry ${used + 1}/${limit} for failed video ${row.id}`);
    } catch (error) {
      console.error(`[vf-custom] auto retry for ${row.id} failed`, error?.message || error);
    }
  }
}
export function installAutoRetry(fn) {
  if (!modEnabled('autoRetry')) return;
  retryJob = fn;
  if (!retryTimer) {
    retryTimer = setInterval(() => { autoRetryTick().catch(error => console.error('[vf-custom] auto retry tick failed', error)); }, 60 * 1000);
    retryTimer.unref?.();
  }
  report('autoRetry', true);
}

// Called by the stock "resume after restart" pass before it restarts running videos.
export function demoteOverflow(db) {
  if (!modEnabled('queueLimit')) return;
  try {
    const limit = maxActiveVideos();
    const rows = db.prepare("SELECT id FROM queue_jobs WHERE status IN ('running','pausing') ORDER BY queued_at ASC, created_at ASC, id ASC").all();
    const overflow = rows.slice(limit);
    if (!overflow.length) return;
    const now = new Date().toISOString();
    db.transaction(() => {
      for (const row of overflow) {
        const changed = db.prepare("UPDATE queue_jobs SET status = 'queued', started_at = NULL, updated_at = ? WHERE id = ? AND status = 'running'").run(now, row.id).changes;
        if (changed) db.prepare("UPDATE pipeline_jobs SET stage = 'queued', stage_detail = ?, updated_at = ? WHERE job_id = ? AND stage NOT IN ('completed','failed','canceled','expired')")
          .run(`Waiting for an active video slot (max ${limit} at once)`, now, row.id);
      }
    })();
    console.log(`[vf-custom] ${overflow.length} video(s) back to the queue; at most ${limit} run at once`);
  } catch (error) { console.error('[vf-custom] demoteOverflow failed', error); }
}

// ---- Custom page (/custom): own HTML with VidForge's stylesheet, owner only ----
function vidforgeStyles() {
  try {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
    return [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].map(m => m[0]).join('\n');
  } catch { return ''; }
}
export function installCustom({ app, db, requireOwner, runtimePath }) {
  installModControls({ app, db, requireOwner, runtimePath });
  const motion = installMotionOffload({modEnabled});
  report('homeMotion',motion.installed,motion.reason||'');
  try { installMapOffload({modEnabled}); report('homeMap',true); }
  catch(error) { report('homeMap',false,String(error.message)); }
  if (modEnabled('chunkWatchdog')) process.env.VIDFORGE_CHUNK_RENDER_STALL_MS = String(chunkStallMs(process.env.VIDFORGE_CHUNK_RENDER_STALL_MS));
  globalThis.__vfCustomApp = app;
  globalThis.__vfCustomOwner = requireOwner;
  // 2026-11-29: drop dead CLOSE-WAIT GET sockets + per-credential 3s /api/queue cache + 2s SQLite read cache for workflows/permits/playback (H12).
  if (process.env.VF_QUEUE_TURBO !== '0') { try { const req = process.getBuiltinModule('module').createRequire(import.meta.url); let Db = null; try { Db = req('better-sqlite3'); } catch { try { Db = req('/app/node_modules/better-sqlite3'); } catch {} } req('./vf-queue-turbo.cjs').install({ app, Database: Db }); } catch (error) { console.error('[vf-custom] vf-queue-turbo unavailable', error); } }
  // 2026-11-29: guard vidforge.job-work AsyncLocalStorage against leaked ghost stores from completed/superseded jobs.
  if (process.env.VF_JOB_CONTEXT_GUARD !== '0') { try { process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-job-context-guard.cjs').install(); } catch (error) { console.error('[vf-custom] vf-job-context-guard unavailable', error); } }
  loadCustomSettings(db);
  app.get('/api/vf-custom/settings', requireOwner, (_req, res) => res.json({ settings: customSettings, defaults: CUSTOM_DEFAULTS }));
  app.patch('/api/vf-custom/settings', requireOwner, (req, res) => {
    try {
      const next = { ...customSettings, ...validateCustom(req.body || {}) };
      db.prepare("INSERT INTO app_settings (key, value_json) VALUES ('vf_custom', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json").run(JSON.stringify(next));
      customSettings = next;
      try { globalThis.__vfDispatchQueued?.(); } catch {}
      res.json({ settings: customSettings, defaults: CUSTOM_DEFAULTS });
    } catch (error) { res.status(error.status || 500).json({ error: String(error.message || error) }); }
  });
  try { homeHealthChannel.install(); } catch { console.warn('[home-health] isolated channel unavailable; native transport retained'); }
  try { installPcBoost({ app, db, requireOwner }); report('pcBoostApi', true); }
  catch (error) { report('pcBoostApi', false, String(error?.message || error)); }
  try { installTransferControls({ app, db, requireOwner }); report('pcTransferApi', true); }
  catch (error) { report('pcTransferApi', false, String(error?.message || error)); }
  app.get('/api/vf-custom/status', requireOwner, (_req, res) => {
    res.json({ version: VERSION, build: buildReport(), runtime,
      boost: { ffmpeg: num(globalThis.__vfPcFfmpegLimit), clipvault: num(globalThis.__vfPcClipvaultLimit),
        ffmpegExtra: num(globalThis.__vfPcBoostFfmpegExtra), pcActive: num(globalThis.__vfPcBoostActive) },
      siglip: { ...siglipStats, textMode: serverTextMode() }, surplusFirst: { ...surplusFirstStats },
      surplusOutputBudget: { ...(surplusOutputBudget.stats || { preparedRequests: 0 }) },
      marketGuard: { ...marketGuardStats }, mapAdmission: { ...mapAdmissionStats },
      ffmpegAdmission: { ...ffmpegAdmissionStats },
      autoRetry: { ...autoRetryStats }, restage: { ...restageStats },
      sheets: { ...sheetStats }, engineRetry: engineRetryStats });
  });
  // Page shell is public HTML (no data); every API it calls is owner-only.
  app.get(['/custom', '/settings/custom'], (_req, res) => res.type('html').send(customPage(vidforgeStyles())));
  report('customPage', true);
}

// Relays for AbortSignal.any() on long-lived source signals (abort-any-relay.cjs, 2026-11-30). Node 22.23.5 leaves
// about 177 bytes per any() call on a source signal until that source dies, and walks all dependants of a source for
// every collected composite. With job signals that live for hours this grew the heap by the hour and made every full
// garbage collection slower (API stalls). Installed once at load, before the app runs.
// Off: /data/runtime/vf-abort-any-relay.json {"enabled": false} (read at start), at run time
// globalThis.__vfAnyRelay.uninstall(). Any failure here leaves Node's own function in place.
// Since 2026-12-15 the same module also takes composites with a timeout input out of Node's keep-alive set right
// after they are made (API memory leak: 96,225 aborted composites kept for good, each holding its caller's data).
// Only that part off: knob {"unpin": false}, at run time globalThis.__vfAnyRelay.state.unpin = false.
try {
  let relayEnabled = true, unpinEnabled = true;
  try {
    const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-abort-any-relay.json', 'utf8'));
    if (knob && knob.enabled === false) relayEnabled = false;
    if (knob && knob.unpin === false) unpinEnabled = false;
  } catch { /* no knob file: on */ }
  if (relayEnabled && !globalThis.__vfAnyRelay) globalThis.__vfAnyRelay = abortAnyRelay.install({ unpin: unpinEnabled });
} catch (error) {
  console.warn('[vf-custom] abort-any-relay not installed: ' + (error && error.message));
}

// Background delete of the b-roll analysis folders (temp-rm-async.cjs, 2026-11-30). The app removes
// /data/tmp/vidforge-video-search/analyze-<uuid> with fs.rmSync on its main thread; on the busy disk that blocked
// the API for up to seconds per folder. The folder is renamed (its path is free at once) and deleted in the
// background. Off: /data/runtime/vf-temp-rm-async.json {"enabled": false} (read at start), at run time
// globalThis.__vfTempRmAsync.uninstall(). Any failure here leaves Node's own rmSync in place.
try {
  let tempRmEnabled = true;
  try {
    const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-temp-rm-async.json', 'utf8'));
    if (knob && knob.enabled === false) tempRmEnabled = false;
  } catch { /* no knob file: on */ }
  if (tempRmEnabled && !globalThis.__vfTempRmAsync) globalThis.__vfTempRmAsync = tempRmAsync.install({});
} catch (error) {
  console.warn('[vf-custom] temp-rm-async not installed: ' + (error && error.message));
}

// Steps-JSON parse memo (steps-memo-install.py, 2026-12-02): every progress update of a video parsed the whole
// pipeline_jobs.steps_json (390-955 KB) only to read each step's status; 36 % of the API main thread plus GC while
// videos planned their chunks (site unreachable). The progress builder's parser now returns a slim
// {step: {status}} object cached per distinct text. Kill switch: /data/runtime/vf-steps-memo.json {"enabled": false}.
export function wrapStepsParse(original) {
  if (typeof original !== 'function' || original.__vfStepsMemo) return original;
  const wrapped = stepsParseMemo.wrapStepsParse(original);
  globalThis.__vfStepsMemo = { stats: wrapped.stats, state: wrapped.state, size: wrapped.size, version: stepsParseMemo.VERSION };
  return wrapped;
}

// Drain throttle (drain-throttle-install.py, 2026-12-02): the scheduler drained a lane after every finished
// operation; with ~3,850 ffmpeg waiters that was 19 % of the API main thread and the website stopped answering.
// Lanes with >= 1000 waiters now drain at most once per second; a skipped drain schedules one redrain.
// Kill switch: /data/runtime/vf-drain-throttle.json {"enabled": false}.
export function wrapDrainThrottle(original, opts) {
  if (typeof original !== 'function' || original.__vfDrainThrottle) return original;
  const wrapped = drainThrottle.wrapDrain(original, opts || {});
  globalThis.__vfDrainThrottle = { cfg: wrapped.cfg, stats: wrapped.stats, state: wrapped.state, lanes: wrapped.lanes, version: drainThrottle.VERSION };
  return wrapped;
}

// Key-region scan speed-up (key-regions-install.py, 2026-12-02): the enclosed-key-region scan after Replicate background
// removal ran 3x per transparent asset on the API main thread (0.1-2.3 s each, 38 % of the thread). Bit-identical
// results, ~3.4x faster, duplicate call skipped. Stats: globalThis.__vfKeyRegionsFast.stats
export function wrapKeyRegions(original, opts) {
  if (typeof original !== 'function' || original.__vfKeyRegionsFast) return original;
  const wrapped = keyRegionsFast.createFastKeyRegions({ original, CKa: opts && opts.CKa, consts: opts && opts.consts });
  globalThis.__vfKeyRegionsFast = { version: keyRegionsFast.VERSION, stats: wrapped.stats };
  return wrapped;
}

// Thumbnail directions (thumbnail-directions-install.py, 2026-12-04): the queue payload field `thumbnailDirections`
// (form field ui/vf-thumb-directions.js) makes package 1 of the thumbnail writer follow the owner's directions; the
// reference thumbnail and the picture idea stay, and that thumbnail stays number 1 after the ranking.
// Knob /data/runtime/vf-thumbnail-directions.json {enabled, pinFirst, maxChars, role}.
export function wrapThumbnailDirections(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbDirections) return original;
  const stats = globalThis.__vfThumbDirections?.stats || thumbnailDirections.newStats();
  const wrapped = thumbnailDirections.wrapSetGenerator(original, { ...native, stats });
  globalThis.__vfThumbDirections = { stats, version: thumbnailDirections.VERSION };
  return wrapped;
}

// archive-fallback-v1 (archive-fallback-install.py, 2026-12-16): b_roll_video searches YouTube first, then the bundle's
// Destockd archive, then the normal fallback chain. Knob /data/runtime/vf-archive-fallback.json {"enabled": true}.
export function wrapArchiveFallback(lookup, native = {}) {
  return archiveFallback.wrapLookup(lookup, archiveFallback.nativeFrom(native));
}

// STT single-letter glitch retry (stt-glitch-retry-install.py, 2026-12-05): a voiceover clip whose transcript came back
// as single letters is transcribed once more with the next STT provider (skipAi33pro); the new transcript is used only
// when it is clean. Knob /data/runtime/vf-stt-glitch-retry.json {enabled, windowSec, minEntries, minSingleShare}.
export function wrapSttGlitchRetry(original, native = {}) {
  if (typeof original !== 'function' || original.__vfSttGlitchRetry) return original;
  const stats = globalThis.__vfSttGlitchRetry?.stats || sttGlitchRetry.newStats();
  const wrapped = sttGlitchRetry.wrapClipTranscribe(original, { ...native, stats });
  globalThis.__vfSttGlitchRetry = { stats, version: sttGlitchRetry.VERSION };
  return wrapped;
}

// Thumbnail safety net (thumbnail-always-install.py, 2026-12-20, owner: thumbnails must always be made): wraps the
// thumbnail set generator outside the directions wrapper; a run with the reference that throws or makes nothing is
// repeated without the reference (title + script). Knob /data/runtime/vf-thumbnail-always.json. Stats __vfThumbAlways.
export function wrapThumbnailAlways(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbAlways) return original;
  const stats = globalThis.__vfThumbAlways?.stats || thumbnailAlways.newStats();
  const wrapped = thumbnailAlways.wrapSetGenerator(original, { ...native, stats });
  globalThis.__vfThumbAlways = { stats, version: thumbnailAlways.VERSION };
  return wrapped;
}

// Thumbnail top-up (thumbnail-always-install.py topup hook, 2026-12-20, owner: "nur das fehlende nachgenerieren"):
// globalThis.__vfThumbTopUp.start(jobId) adds only the missing thumbnails of a finished video (cron vf-thumb-autofix.py).
export function createThumbTopUp(native = {}) {
  return thumbnailAlways.createTopUp(native);
}
