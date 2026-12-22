// home-scene-retry-hot.mjs (2026-12-21): puts home-scene-retry-v1 and the matching home-dispatch-limit.cjs on the live
// API without a restart: plain CDP Runtime calls (evaluate, getProperties on [[Scopes]], callFunctionOn), no breakpoints.
// usage (inside the container): node home-scene-retry-hot.mjs <port> probe|install|uninstall|stats
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'probe';
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map(), G = 'vf-scene-retry';
ws.onmessage = ev => { const m = JSON.parse(ev.data), w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
setTimeout(() => { console.log('timeout'); process.exit(2); }, 90000).unref();
const ref = async expression => { const r = await send('Runtime.evaluate', { expression, objectGroup: G, returnByValue: false }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result; };
const call = async (objectId, functionDeclaration, args = []) => { const r = await send('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: args, returnByValue: true, objectGroup: G }); return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 500) : r.result.value; };
const props = async (objectId, own = true) => send('Runtime.getProperties', { objectId, ownProperties: own, generatePreview: false, objectGroup: G });
// variables of the closures of a function, innermost first; stops at the first scope holding all wanted names
async function closure(fn, want) {
  if (!fn || fn.type !== 'function') throw new Error('not a function: ' + JSON.stringify(fn).slice(0, 120));
  const s = ((await props(fn.objectId, false)).internalProperties || []).find(p => p.name === '[[Scopes]]');
  for (const x of (await props(s.value.objectId)).result || []) {
    if (!x.value?.objectId || /^Global/.test(x.value.description || '')) continue;
    const vars = new Map(((await props(x.value.objectId)).result || []).map(v => [v.name, v.value]));
    if (want.every(n => vars.has(n))) return vars;
  }
  return null;
}
const STATS = `JSON.stringify({retry:globalThis.__vfHomeSceneRetry||null,cap:globalThis.__vfHomeQueue.stats().capacity,scopes:globalThis.__vfHomeQueue.stats().active,rec:[...globalThis.__vfHomeRecoveryItems.values()].reduce((o,x)=>{const k=(x.started?'run':'wait')+(x.scope?.sceneWait?'-scene':'');o[k]=(o[k]||0)+1;return o},{})})`;
try {
  if (mode !== 'stats') {
    // 1) the dependency object of the live wrapHomeScenes (home-scenes.mjs)
    let render = (await closure(await ref('globalThis.__vfSchedulerLane'), ['C7t']))?.get('C7t'), deps = null;
    for (let i = 0; i < 6 && render && !deps; i++) {
      const v = await closure(render, ['original', 'd']);
      if (v && v.get('d')?.objectId && await call(v.get('d').objectId, 'function(){return typeof this.runCli==="function"&&typeof this.runRecovery==="function"&&!!this.stats&&"fallback" in this.stats}') === true) deps = v.get('d');
      else render = v?.get('original');
    }
    if (!deps) throw new Error('live scene dependencies not found');
    // 2) the home-dispatch-limit exports the live queue uses
    const capacity = await closure(await ref('globalThis.__vfHomeQueue.blackAdmission.capacity'), ['getCapacity']);
    const limit = (await closure(capacity.get('getCapacity'), ['homeDispatch']))?.get('homeDispatch');
    if (!limit?.objectId) throw new Error('live dispatch limit not found');
    console.log('found:', await call(deps.objectId, 'function(){return "scene deps, wrapped="+!!this.__vfSceneRetry}'), '|', await call(limit.objectId, 'function(){return Object.keys(this).join(",").slice(0,200)}'));
    const REQ = 'const r=process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");const fresh=f=>{const p=r.resolve(f);const old=r.cache[p];delete r.cache[p];try{return r(p)}catch(e){if(old)r.cache[p]=old;throw e}};';
    if (mode === 'install') {
      console.log('limit:', await call(limit.objectId, `function(){${REQ}const p="/app/server/dist/vf-custom/home-dispatch-limit.cjs";const n=fresh(p);if(this===n)return "same object";globalThis.__vfDispatchLimitBefore=globalThis.__vfDispatchLimitBefore||{...this};for(const k of ["dispatchCapacity","rawDispatchCapacity","recoveryAdjustment","recoveryPending","readLimit"])this[k]=n[k];return "swapped"}`));
      console.log('retry:', await call(deps.objectId, `function(){${REQ}if(this.__vfSceneRetry)return "already";const m=fresh("/app/server/dist/vf-custom/home-scene-retry.cjs");m.wrapDeps(this);return m.VERSION+" on"}`));
    } else if (mode === 'uninstall') {
      console.log('retry:', await call(deps.objectId, 'function(){const i=globalThis.__vfHomeSceneRetryInstance;const ok=i?i.unwrap(this):false;delete globalThis.__vfHomeSceneRetryInstance;delete globalThis.__vfHomeSceneRetry;return ok}'));
      console.log('limit:', await call(limit.objectId, 'function(){const b=globalThis.__vfDispatchLimitBefore;if(!b)return "nothing to restore";Object.assign(this,b);delete globalThis.__vfDispatchLimitBefore;return "restored"}'));
    }
  }
  console.log((await send('Runtime.evaluate', { expression: STATS, returnByValue: true })).result.value);
} catch (e) { console.log('ERROR', e.message); process.exitCode = 1; }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch { /* closing */ } ws.close(); }
