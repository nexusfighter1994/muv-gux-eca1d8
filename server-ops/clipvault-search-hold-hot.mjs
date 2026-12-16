// hold-hot.mjs (2026-12-16): switch off the ClipVault search pause in the running API without a breakpoint:
// env threshold 0 (read by the bundle per call) and reset of the pause state object Wy (module scope, reached through
// [[Scopes]] of a published bundle function; plain Runtime calls only, no Debugger domain).
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'read';
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 60000); const G = 'vf-hold';
try {
  if (mode === 'apply') { const r = await send('Runtime.evaluate', { returnByValue: true, expression: "process.env.VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD='0'" }); console.log('env set:', r.result.value); }
  const fn = await send('Runtime.evaluate', { expression: 'globalThis.__vfSchedulerLane', objectGroup: G });
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false });
  const sc = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  const sl = await send('Runtime.getProperties', { objectId: sc.value.objectId, ownProperties: true });
  let wy = null;
  for (const s of sl.result || []) { if (!s.value || !s.value.objectId || /^Global/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true });
    const hit = (sv.result || []).find(v => v.name === 'Wy'); if (hit && hit.value && hit.value.objectId) { wy = hit.value.objectId; break; } }
  if (!wy) throw new Error('Wy not found');
  const fnText = mode === 'apply'
    ? "function(){ const before = JSON.stringify(this); if (!('openUntil' in this && 'probeInFlight' in this)) return 'unexpected shape ' + before; this.openUntil = 0; this.probeInFlight = false; this.consecutiveTimeouts = 0; return 'before ' + before + ' after ' + JSON.stringify(this) + ' env ' + process.env.VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD; }"
    : "function(){ return JSON.stringify(this) + ' now ' + Date.now() + ' env ' + process.env.VIDFORGE_CLIPVAULT_SEARCH_HOLD_THRESHOLD; }";
  const r = await send('Runtime.callFunctionOn', { objectId: wy, functionDeclaration: fnText, returnByValue: true });
  console.log(mode + ':', r.result.value);
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); ws.close(); setTimeout(() => process.exit(0), 200); }
