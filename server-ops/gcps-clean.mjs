// gcps-clean.mjs (2026-12-15): one-time cleanup of Node's gcPersistentSignals in the live API.
// Takes out composites that are aborted and have no 'abort' listener: they can never fire again, Node only forgot
// them. Uses Node's own way out (add + remove one listener). Plain CDP Runtime calls only, no pause, no snapshot.
// usage: node gcps-clean.mjs <port> count | clean <perBatch> <pauseMs> [maxBatches]
// Keep the batches small (1000 with 15 s pause): on 2026-12-15 ten batches of 10,000 within a minute freed 1.4 GB,
// and the finalization callbacks of ~96,000 composites dying at once stalled the API once for 18-22 s.
const port = Number(process.argv[2] || 9229), mode = process.argv[3] || 'count';
const perBatch = Number(process.argv[4] || 1000), pauseMs = Number(process.argv[5] || 15000), maxBatches = Number(process.argv[6] || 200);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 900000);
const G = 'vf-gcps-clean'; const t0 = Date.now();
const FN = `function(limit){
  const find = (o, name) => Object.getOwnPropertySymbols(o).find(s => s.description === name);
  let kEvents, kComposite; const stuck = []; let n = 0, live = 0, withListener = 0, timeouts = 0;
  this.forEach(sig => { n += 1;
    if (!kEvents) kEvents = find(sig, 'kEvents'); if (!kComposite) kComposite = find(sig, 'kComposite');
    if (sig[kComposite] !== true) { timeouts += 1; return; }
    if (!sig.aborted) { live += 1; return; }
    const root = sig[kEvents] && sig[kEvents].get('abort'); if (root && root.size > 0) { withListener += 1; return; }
    if (stuck.length < limit) stuck.push(sig); else stuck.more = (stuck.more || 0) + 1; });
  const noop = function vfGcpsClean() {}; let done = 0, errors = 0; const before = this.size;
  for (const sig of stuck) { try { sig.addEventListener('abort', noop); sig.removeEventListener('abort', noop); done += 1; } catch (e) { errors += 1; } }
  const m = process.memoryUsage();
  return JSON.stringify({ size: before, after: this.size, timeouts, live, withListener, stuckSeen: stuck.length + (stuck.more || 0), done, errors, heapUsed: Math.round(m.heapUsed / 1048576), rss: Math.round(m.rss / 1048576) });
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
  for (let b = 0; b < (mode === 'clean' ? maxBatches : 1); b += 1) {
    const t1 = Date.now();
    const r = await send('Runtime.callFunctionOn', { objectId: setId, functionDeclaration: FN, arguments: [{ value: mode === 'clean' ? perBatch : 0 }], returnByValue: true, objectGroup: G });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 600));
    const g = JSON.parse(r.result.value);
    console.log(new Date().toISOString().slice(11, 19), mode, 'batch', b, `set ${g.size} -> ${g.after} | stuck seen ${g.stuckSeen}, taken out ${g.done}, errors ${g.errors} | live composites ${g.live}, with listener ${g.withListener}, timeouts ${g.timeouts} | heapUsed ${g.heapUsed} MB rss ${g.rss} MB | call ${Date.now() - t1} ms`);
    if (mode !== 'clean' || g.stuckSeen <= g.done || g.done === 0) break;
    await new Promise(r2 => setTimeout(r2, pauseMs));
  }
} catch (e) { console.log('ERROR', e.message); }
finally { try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {} clearTimeout(timer); console.log('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200); }
