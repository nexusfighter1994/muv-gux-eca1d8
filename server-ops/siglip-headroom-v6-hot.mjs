// siglip-headroom-v6-hot.mjs (2026-12-21): swaps siglip-recovery-headroom v5 -> v6 on the live Home SigLIP queue WITHOUT
// breakpoints: Runtime.evaluate (queue + its drain), getProperties on the drain's [[Scopes]] (the install() deps:
// getState, getCapacity, claim, scopes, isAborted, newNonce), callFunctionOn(queue) -> restore v5, install v6 with
// the same deps. usage (inside the container): node siglip-headroom-v6-hot.mjs <port> probe|install
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'probe';
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 60000);
const G = 'vf-headroom-v6';
try {
  const q = await send('Runtime.evaluate', { expression: 'globalThis.__vfHomeSiglipQueue', objectGroup: G });
  const d = await send('Runtime.evaluate', { expression: 'globalThis.__vfHomeSiglipQueue.drain', objectGroup: G });
  if (!q.result.objectId || d.result.type !== 'function') throw new Error('queue or drain missing');
  const props = await send('Runtime.getProperties', { objectId: d.result.objectId, ownProperties: false, objectGroup: G });
  const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, objectGroup: G });
  const want = ['getState', 'getCapacity', 'claim', 'scopes', 'isAborted', 'newNonce'];
  let vars = null;
  for (const s of sl.result || []) {
    if (!s.value || !s.value.objectId || /^Global|^Module/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, objectGroup: G });
    const m = new Map((sv.result || []).map(v => [v.name, v.value]));
    if (want.every(n => m.has(n))) { vars = m; break; }
  }
  if (!vars) throw new Error('install() deps not found in the drain closure');
  if (mode === 'probe') {
    console.log('probe:', JSON.stringify(Object.fromEntries(want.map(n => [n, vars.get(n).type + (vars.get(n).className ? ':' + vars.get(n).className : '')]))));
  } else {
    const fn = `function(getState,getCapacity,claim,scopes,isAborted,newNonce){
      const h=this.__vfRecoveryHeadroom; if(!h) return "no headroom installed"; if(h.version===6) return "already v6";
      if(h.version!==5) return "unexpected version "+h.version;
      const req=process.getBuiltinModule("node:module").createRequire("/app/server/dist/vf-custom/home-siglip.mjs");
      const file=req.resolve("./siglip-recovery-headroom.cjs"); delete req.cache[file];
      const M=req("./siglip-recovery-headroom.cjs");
      if(typeof M.install!=="function"||typeof M.createJobRecoveryCap!=="function") return "new module not v6";
      const oldDrain=this.drain,oldStats=this.stats;
      // restore() refuses when another wrapper (server total cap) sits on stats; then install v6 on top of v5:
      // v6 replaces drain (v5's drain is never called again) and wraps the current stats chain.
      try { h.restore(); } catch (e) { /* stats owned by another wrapper: install on top */ }
      try { M.install(this,{getState,getCapacity,claim,scopes,isAborted,newNonce}); }
      catch(e){ this.drain=oldDrain; this.stats=oldStats; this.__vfRecoveryHeadroom=h; return "install failed, v5 put back: "+String(e&&e.message||e).slice(0,200); }
      this.drain();
      const st=this.stats();
      return JSON.stringify({version:this.__vfRecoveryHeadroom.version,jobRecoveryCap:st.jobRecoveryCap,recoveringByJob:st.recoveringByJob,active:st.active,submitted:st.submitted,queued:st.gpuQueued});
    }`;
    const args = want.map(n => ({ objectId: vars.get(n).objectId }));
    const r = await send('Runtime.callFunctionOn', { objectId: q.result.objectId, functionDeclaration: fn, arguments: args, returnByValue: true, objectGroup: G });
    console.log('install:', r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 600) : r.result.value);
  }
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); ws.close(); setTimeout(() => process.exit(0), 200); }
