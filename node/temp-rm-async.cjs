'use strict';
// Removes the b-roll analysis folders without blocking the API (2026-11-30).
//
// The app deletes the working folder of every candidate analysis with fs.rmSync(dir, {recursive: true}) on its main
// thread (/data/tmp/vidforge-video-search/analyze-<uuid>: the downloaded clip, trims, frames). On the busy disk that
// can take seconds; a CPU profile of 20:59Z showed 2.65 s of 22.7 s inside that one call, and for that long the
// API answers nothing and hands out no work.
//
// Here the folder is renamed (one quick step, so its path is free at once, as after a delete) and the renamed folder
// is deleted in the background, two at a time. Everything else goes to Node's rmSync unchanged. If the rename fails
// for any reason other than "not there", Node's rmSync does the job as before. Leftovers of a crash keep the
// "analyze-" prefix, so the existing clean-up (app sweep and cron vidforge-tmp-cleanup) removes them.
const nativeFs = require('node:fs');

const VERSION = 'temp-rm-async-v1';
const PATTERNS = [/^\/data\/tmp\/vidforge-video-search\/analyze-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/];

function install({ fs = nativeFs, patterns = PATTERNS, concurrency = 2, syncExports = true } = {}) {
  const desc = Object.getOwnPropertyDescriptor(fs, 'rmSync');
  if (!desc || typeof desc.value !== 'function') throw new Error('fs.rmSync not found');
  if (desc.value.__vfTempRmAsync) return desc.value.__vfTempRmAsync;
  const original = desc.value;
  const stats = { version: VERSION, installedAt: new Date().toISOString(), calls: 0, passed: 0, moved: 0, missing: 0, fallbacks: 0,
    deleted: 0, deleteErrors: 0, queued: 0, running: 0, renameMs: 0, lastError: null };
  const state = { enabled: true };
  const queue = [];
  let seq = 0;
  const sync = () => { if (syncExports) { try { require('node:module').syncBuiltinESMExports(); } catch (error) { /* named imports keep the old function */ } } };

  function drain() {
    while (stats.running < concurrency && queue.length > 0) {
      const target = queue.shift();
      stats.queued = queue.length;
      stats.running += 1;
      fs.promises.rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 }).then(
        () => { stats.deleted += 1; },
        error => { stats.deleteErrors += 1; stats.lastError = String((error && error.message) || error).slice(0, 200); },
      ).finally(() => { stats.running -= 1; drain(); });
    }
  }

  function rmSync(path, options) {
    stats.calls += 1;
    if (!state.enabled || typeof path !== 'string' || !options || options.recursive !== true || !patterns.some(pattern => pattern.test(path))) {
      stats.passed += 1;
      return Reflect.apply(original, this, arguments);
    }
    const target = `${path}.vf-rm-${process.pid}-${++seq}`;
    const started = performance.now();
    try {
      fs.renameSync(path, target);
    } catch (error) {
      if (error && error.code === 'ENOENT' && options.force === true) { stats.missing += 1; return undefined; }
      stats.fallbacks += 1;
      return Reflect.apply(original, this, arguments);
    }
    stats.renameMs = Math.round((stats.renameMs + performance.now() - started) * 100) / 100;
    stats.moved += 1;
    queue.push(target);
    stats.queued = queue.length;
    drain();
    return undefined;
  }

  const api = {
    VERSION, stats, state, original,
    idle: () => stats.running === 0 && queue.length === 0,
    uninstall() { state.enabled = false; if (fs.rmSync === rmSync) { Object.defineProperty(fs, 'rmSync', desc); sync(); } },
  };
  Object.defineProperty(rmSync, '__vfTempRmAsync', { value: api });
  Object.defineProperty(fs, 'rmSync', { ...desc, value: rmSync });
  sync();
  return api;
}

module.exports = { VERSION, PATTERNS, install };
