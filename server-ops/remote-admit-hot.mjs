// remote-admit-hot.mjs (2026-12-15): attaches the disk module remote-admit.cjs to the RAM gate of the running API.
// The running gate (loaded before the module existed) has no getDecide, so its own decide function is taken from the
// closure of gate.rollback with plain CDP Runtime calls (evaluate, getProperties on [[Scopes]], callFunctionOn).
// No Debugger domain, no pause. After the next API start the gate loads the module by itself.
// usage: node remote-admit-hot.mjs <port> <path of a file next to remote-admit.cjs> [probe]
const port = Number(process.argv[2] || 9229), anchor = process.argv[3] || '/app/server/dist/vf-custom/custom.mjs', mode = process.argv[4] || 'install';
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 60000);
const G = 'vf-remote-admit-hot';
try {
  const state = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => { const g = globalThis.__vfRealHeadroom; return JSON.stringify({ gate: typeof g, version: g && g.__vfRealHeadroomVersion, setDecide: typeof (g && g.setDecide), getDecide: typeof (g && g.getDecide), remote: !!(g && g.remoteAdmit && g.remoteAdmit.installed), global: !!(globalThis.__vfRemoteAdmit && globalThis.__vfRemoteAdmit.installed) }); })()` });
  const st = JSON.parse(state.result.value); console.log('state:', JSON.stringify(st));
  if (st.gate !== 'function' || st.setDecide !== 'function') throw new Error('no RAM gate with setDecide');
  if (st.remote || st.global) throw new Error('already installed: nothing done');
  const fn = await send('Runtime.evaluate', { expression: 'globalThis.__vfRealHeadroom.rollback', objectGroup: G, returnByValue: false });
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false, generatePreview: false });
  const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  if (!scopes) throw new Error('no [[Scopes]] on rollback');
  const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false });
  let decide = null, activeDecide = null;
  for (const s of sl.result || []) {
    if (!s.value || !s.value.objectId || /^(Global|Module|Script)/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false });
    const d = (sv.result || []).find(v => v.name === 'decide'), a = (sv.result || []).find(v => v.name === 'activeDecide');
    if (d && d.value && d.value.type === 'function' && a && a.value && a.value.type === 'function') { decide = d.value.objectId; activeDecide = a.value.objectId; console.log('found decide + activeDecide in scope', s.value.description); break; }
  }
  if (!decide) throw new Error('the gate\'s decide was not found in the closure of rollback');
  const same = await send('Runtime.callFunctionOn', { objectId: decide, functionDeclaration: 'function(other){ return this === other; }', arguments: [{ objectId: activeDecide }], returnByValue: true });
  console.log('gate currently uses its own decide:', same.result.value);
  if (same.result.value !== true) throw new Error('another decide is active on the gate: nothing done');
  if (mode === 'probe') { console.log('probe only'); }
  else {
    const r = await send('Runtime.callFunctionOn', { objectId: decide, returnByValue: true, arguments: [{ value: anchor }],
      functionDeclaration: `function(anchor){ const req = process.getBuiltinModule('module').createRequire(anchor); const api = req('./remote-admit.cjs').attach(globalThis.__vfRealHeadroom, { baseDecide: this }); return JSON.stringify({ installed: api.installed, version: api.version, stats: api.stats }); }` });
    console.log('install:', r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 500) : r.result.value);
  }
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); ws.close(); setTimeout(() => process.exit(0), 200); }
