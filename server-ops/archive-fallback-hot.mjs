// archive-fallback-hot.mjs (2026-12-16, v2 names 17.12.): install archive-fallback-v1/v2 in the running API without a restart and without
// a breakpoint. Loads node/archive-fallback.cjs from /app/server/dist/vf-custom, then wraps the cached b_roll_video
// renderer in the bundle's renderer map (module scope, reached through [[Scopes]] of a published bundle function).
// Plain Runtime calls only, no Debugger domain. Bundle names of 2026.12.08.13: renderer map hht, search EU, error lS
// (override with VF_AF_CACHE / VF_AF_SEARCH / VF_AF_ERROR after an update).
// Usage inside the container: node archive-fallback-hot.mjs <inspector port> read|apply
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'read';
const NAMES = { cache: process.env.VF_AF_CACHE || 'hht', search: process.env.VF_AF_SEARCH || 'EU', noVideo: process.env.VF_AF_ERROR || 'lS',
  writer: process.env.VF_AF_WRITER || 'NWn', fallbackWriter: process.env.VF_AF_FALLBACK_WRITER || 'MWn',   // english-query-v1 needs the writers
  pick: process.env.VF_AF_PICK || 'Wyo', status: process.env.VF_AF_STATUS || 'H8e', cap: process.env.VF_AF_CAP || 'D9' };   // v2 (17.12.): Storyblocks after YouTube
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 90000); const G = 'vf-archive-fallback';
const READ = "function(){ const f = this.get('b_roll_video'); const s = globalThis.__vfArchiveFallback && globalThis.__vfArchiveFallback.stats; "
  + "const q = globalThis.__vfEnglishQuery && globalThis.__vfEnglishQuery.stats; "
  + "const o = s ? Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'hours')) : null; "
  + "const qe = q ? Object.fromEntries(Object.entries(q).filter(([k]) => k !== 'hours')) : null; "
  + "return JSON.stringify({ renderers: this.size, broll: typeof f, wrapped: f && f.__vfArchiveFallback || false, stats: o, english: qe }); }";
try {
  if (mode === 'apply') {
    const r = await send('Runtime.evaluate', { returnByValue: true, expression:
      "(() => { const req = process.getBuiltinModule('module').createRequire('/app/server/dist/vf-custom/hot.cjs'); "
      + "const p = req.resolve('./archive-fallback.cjs'); delete req.cache[p]; const m = req(p); "
      + "globalThis.__vfArchiveFallbackModule = m; return m.VERSION; })()" });
    console.log('module:', r.result.value ?? JSON.stringify(r.exceptionDetails && r.exceptionDetails.exception && r.exceptionDetails.exception.description));
  }
  const fn = await send('Runtime.evaluate', { expression: 'globalThis.__vfSchedulerLane', objectGroup: G });
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false });
  const sc = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  const sl = await send('Runtime.getProperties', { objectId: sc.value.objectId, ownProperties: true });
  const found = {};
  for (const s of sl.result || []) {
    if (!s.value || !s.value.objectId || /^Global/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true });
    for (const [key, name] of Object.entries(NAMES)) {
      const hit = (sv.result || []).find(v => v.name === name);
      if (hit && hit.value && !found[key]) found[key] = hit.value;
    }
    if (found.cache && found.search && found.writer && found.fallbackWriter && found.pick && found.status && found.cap) break;
  }
  if (!found.cache || !found.cache.objectId) throw new Error('renderer map ' + NAMES.cache + ' not found');
  if (!found.search || found.search.type !== 'function') throw new Error('search ' + NAMES.search + ' not found');
  console.log('found:', Object.entries(found).map(([k, v]) => k + '=' + (v.className || v.type) + (v.description ? '(' + String(v.description).slice(0, 30) + ')' : '')).join(' '));
  if (mode === 'apply') {
    const ref = (x) => (x && x.objectId ? { objectId: x.objectId } : { value: null });
    const args = [ref(found.search), ref(found.noVideo), ref(found.writer), ref(found.fallbackWriter), ref(found.pick), ref(found.status), ref(found.cap)];
    const r = await send('Runtime.callFunctionOn', { objectId: found.cache.objectId, returnByValue: true, arguments: args,
      functionDeclaration: "function(search, NoVideo, writer, fallbackWriter, pick, status, cap){ const m = globalThis.__vfArchiveFallbackModule; if (!m) return 'module not loaded'; "
      + "return m.hotInstall(this, (...a) => search(...a), NoVideo, { rewrap: " + (process.env.VF_AF_REWRAP === '1') + ", "
      + "writer: typeof writer === 'function' ? (...a) => writer(...a) : null, fallbackWriter: typeof fallbackWriter === 'function' ? (...a) => fallbackWriter(...a) : null, "
      + "storyblocks: typeof pick === 'function' ? (...a) => pick(...a) : null, "
      + "storyblocksStatus: typeof status === 'function' && typeof cap === 'function' ? () => status({ dailyCap: cap() }) : null }); }" });
    console.log('install:', r.result.value ?? JSON.stringify(r.exceptionDetails && r.exceptionDetails.exception && r.exceptionDetails.exception.description));
  }
  const r = await send('Runtime.callFunctionOn', { objectId: found.cache.objectId, functionDeclaration: READ, returnByValue: true });
  console.log('state:', r.result.value);
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); ws.close(); setTimeout(() => process.exit(0), 200); }
