// gcps-reasons.mjs (2026-12-15): what the signals stuck in Node's gcPersistentSignals look like (read-only).
// Plain CDP Runtime calls only. Does NOT read reason.stack (reading it would change what the reason keeps alive).
const port = Number(process.argv[2] || 9229);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 120000);
const G = 'vf-gcps-reasons'; const t0 = Date.now();
const FN = `function(){
  const find = (o, name) => Object.getOwnPropertySymbols(o).find(s => s.description === name);
  let kEvents, kComposite, kSources, kTimeout, kDependants; const relay = AbortSignal.any && AbortSignal.any.__vfAnyRelay;
  const kinds = {}, reasons = new Map(), srcKinds = {}; let n = 0, errors = 0;
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const visit = sig => { n += 1; try {
    if (!kEvents) kEvents = find(sig, 'kEvents'); if (!kComposite) kComposite = find(sig, 'kComposite'); if (!kSources) kSources = find(sig, 'kSourceSignals'); if (!kTimeout) kTimeout = find(sig, 'kTimeout'); if (!kDependants) kDependants = find(sig, 'kDependantSignals');
    const isComposite = sig[kComposite] === true, isTimeout = sig[kTimeout] === true;
    const root = sig[kEvents] && sig[kEvents].get('abort'); const listeners = root ? root.size : 0;
    const kind = (isComposite ? 'composite' : isTimeout ? 'timeout' : 'plain') + (sig.aborted ? ' aborted' : ' live') + (listeners ? ' withListener' : ' noListener');
    bump(kinds, kind);
    if (!sig.aborted || listeners) return;
    const r = sig.reason; let key;
    if (r && typeof r === 'object') { let own = ''; try { own = Object.keys(r).slice(0, 6).join(','); } catch {} key = (r.constructor && r.constructor.name) + ' name=' + String(r.name) + ' msg=' + String(r.message).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').replace(/\\d+/g, '#').slice(0, 70) + (own ? ' own=' + own : ''); }
    else key = typeof r + ' ' + String(r).slice(0, 60);
    reasons.set(key, (reasons.get(key) || 0) + 1);
    if (isComposite) { let alive = 0, all = 0, t = 0, rel = 0, plainAborted = 0, plainLive = 0; const set = sig[kSources];
      if (set) for (const ref of set) { all += 1; const s = ref.deref(); if (s === undefined) continue; alive += 1; if (s[kTimeout] === true) t += 1; else if (relay && false) rel += 1; else if (s.aborted) plainAborted += 1; else plainLive += 1; }
      bump(srcKinds, 'sources ' + all + ' alive ' + alive + ' (timeout ' + t + ', plain aborted ' + plainAborted + ', plain live ' + plainLive + ')'); }
  } catch (e) { errors += 1; } };
  this.forEach(visit);
  return JSON.stringify({ size: this.size, n, errors, kinds, reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25), srcKinds: Object.entries(srcKinds).sort((a, b) => b[1] - a[1]).slice(0, 14),
    relay: relay ? relay.stats : null, mem: process.memoryUsage(), up: process.uptime(), exec: process.execArgv, prep: typeof Error.prepareStackTrace, stl: Error.stackTraceLimit });
}`;
try {
  const fn = await send('Runtime.evaluate', { expression: 'AbortSignal.timeout', objectGroup: G, returnByValue: false });
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false, generatePreview: false });
  const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false });
  let setId = null;
  for (const s of sl.result || []) { if (!s.value || !s.value.objectId || /^Global/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false });
    const hit = (sv.result || []).find(v => v.name === 'gcPersistentSignals'); if (hit && hit.value && hit.value.objectId) { setId = hit.value.objectId; break; } }
  if (!setId) throw new Error('gcPersistentSignals not found');
  const t1 = Date.now();
  const r = await send('Runtime.callFunctionOn', { objectId: setId, functionDeclaration: FN, returnByValue: true, objectGroup: G });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600));
  const g = JSON.parse(r.result.value);
  console.log(new Date().toISOString(), 'size', g.size, 'walk', Date.now() - t1, 'ms errors', g.errors, '| heapUsed', (g.mem.heapUsed / 1048576).toFixed(0), 'MB rss', (g.mem.rss / 1048576).toFixed(0), 'MB up', (g.up / 3600).toFixed(2), 'h | execArgv', JSON.stringify(g.exec), 'prepareStackTrace', g.prep, 'stackTraceLimit', g.stl);
  console.log('kinds:'); for (const [k, v] of Object.entries(g.kinds).sort((a, b) => b[1] - a[1])) console.log(String(v).padStart(8), k);
  console.log('reasons of aborted signals without listener:'); for (const [k, v] of g.reasons) console.log(String(v).padStart(8), k);
  console.log('their sources:'); for (const [k, v] of g.srcKinds) console.log(String(v).padStart(8), k);
  console.log('relay stats:', JSON.stringify(g.relay));
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); console.log('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200); }
