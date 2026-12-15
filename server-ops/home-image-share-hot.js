(() => { try {
  // home-image-share-hot (2026-12-15): attaches the disk module home-image-share.cjs to the running Home queue, or
  // swaps an attached older version for the one on disk. Plain evaluate, no breakpoint. The module is wired into
  // home-queue.mjs for the next API start.
  // Off: globalThis.__vfHomeImageShare.uninstall() or knob /data/runtime/vf-home-image-share.json {"slots": 0}.
  const G = globalThis, q = G.__vfHomeQueue;
  if (!q || typeof q.drain !== 'function' || !q.blackAdmission) return 'no Home queue with blackAdmission: nothing done';
  const req = process.getBuiltinModule('module').createRequire('/app/server/dist/vf-custom/home-queue.mjs');
  const file = req.resolve('./home-image-share.cjs');
  delete req.cache[file];
  const share = req('./home-image-share.cjs'), pool = req('./home-pool-claim.cjs');
  const old = G.__vfHomeImageShare; let before = 'none';
  if (old) {
    if (old.version === share.VERSION) return 'already installed: ' + JSON.stringify(old.stats);
    before = old.version + ' (admitted ' + old.stats.admitted + ', errors ' + old.stats.errors + ')';
    const r = old.uninstall();
    if (r !== 'uninstalled') return 'the attached share could not be taken out cleanly (' + r + '): nothing changed';
    delete G.__vfHomeImageShare;
  }
  const adm = q.blackAdmission;
  const canClaim = pool.limitCompositions(pool.poolScopesOnly(pool.makeCanClaim({ getCapacity: adm.capacity })));
  const isAborted = w => { try { if (typeof w.checkAbort === 'function') w.checkAbort(); return false; } catch { return true; } };
  const api = share.attach(q, adm, { isAborted, canClaim });
  return 'installed ' + api.version + ' (before: ' + before + '), slots ' + api.slots() + ', picture steps in work now ' + api.imageCount() + ', Home scopes ' + adm.scopes.size + '/' + adm.capacity();
} catch (e) { return 'ERR ' + String((e && e.stack) || e).slice(0, 500); } })()
