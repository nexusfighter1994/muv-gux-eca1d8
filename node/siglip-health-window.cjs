'use strict';
// vf-custom:siglip-health-window-v2 (2026-11-26): use a 6s sliding peak of local submitted count
// when estimating external active_tasks, so 3s-stale /health polls never falsely throttle Home
// SigLIP capacity below 8 when batches finish between polls.
const { READY_MS } = require('./siglip-native-cap.cjs');

const PEAK_WINDOW_MS = 6000;
const samples = [];

function peakSubmitted(submitted, now) {
  const cur = Math.max(0, Number(submitted) || 0);
  samples.push({ t: now, v: cur });
  const cutoff = now - PEAK_WINDOW_MS;
  while (samples.length > 1 && samples[0].t < cutoff) samples.shift();
  if (samples.length > 256) samples.splice(0, samples.length - 256);
  let peak = cur;
  for (const s of samples) if (s.v > peak) peak = s.v;
  return peak;
}

function capacity({ health, checkedAt, config, submitted = 0, now = Date.now(), usePeak = true }) {
  if (config?.enabled !== true || config.siglipEnabled !== true || !Number.isSafeInteger(config.siglipConcurrency) ||
    health?.ready !== true || health.device !== 'cuda' || health.model_id !== 'google/siglip2-base-patch16-384' ||
    health.model_revision !== 'f775b65a79762255128c981547af89addcfe0f88' || health.multi_query !== true ||
    !Number.isSafeInteger(health.configured_concurrency) || !Number.isFinite(checkedAt) || checkedAt <= 0 || now < checkedAt || now - checkedAt >= READY_MS) return 0;
  const effSubmitted = usePeak ? peakSubmitted(submitted, now) : Math.max(0, Number(submitted) || 0);
  const external = Math.max(0, (Number(health.active_tasks) || 0) - effSubmitted);
  return Math.max(0, Math.min(25, config.siglipConcurrency, health.configured_concurrency) - external);
}

function install(health, { readConfig, submitted = () => globalThis.__vfHomeSiglipQueue?.statsSubmitted?.() || 0, now = Date.now }) {
  const previous = health.__vfWindow102;
  if (previous?.version === 'window-peak-v2' && previous?.readyMs === READY_MS) return previous;
  if (typeof health.snapshot !== 'function' || typeof health.getCapacity !== 'function') throw Error('Unexpected health interface');
  const original = health.getCapacity;
  const wrapped = () => {
    try { return capacity({ ...health.snapshot(), config: readConfig(), submitted: submitted(), now: now() }); }
    catch { return 0; }
  };
  const handle = {
    version: 'window-peak-v2',
    at: new Date().toISOString(),
    readyMs: READY_MS,
    restore() {
      if (health.getCapacity !== wrapped) throw Error('Health ownership changed');
      health.getCapacity = original;
      if (previous) health.__vfWindow102 = previous; else delete health.__vfWindow102;
    },
  };
  health.getCapacity = wrapped;
  health.__vfWindow102 = handle;
  return handle;
}

module.exports = { capacity, install, peakSubmitted, PEAK_WINDOW_MS };

