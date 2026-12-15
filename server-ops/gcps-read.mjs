// gcps-read.mjs (2026-12-15): reads Node's internal gcPersistentSignals set (signals Node keeps alive because an
// 'abort' listener is attached) and groups the listeners by source text. Plain CDP Runtime calls only
// (evaluate, getProperties on [[Scopes]], callFunctionOn). No Debugger domain, no pause, no heap snapshot.
// usage: node gcps-read.mjs <port> [samplesPerGroup] [groupsToSample]
const port = Number(process.argv[2] || 9229), perGroup = Number(process.argv[3] || 0), groupsToSample = Number(process.argv[4] || 4);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 150000);
const G = 'vf-gcps-read';
const t0 = Date.now();
const show = v => { if (!v) return 'undefined'; if (v.type === 'undefined') return 'undefined'; if (v.subtype === 'null') return 'null';
  if (v.type === 'string') return JSON.stringify(v.value.length > 70 ? v.value.slice(0, 70) + '…(' + v.value.length + ')' : v.value);
  if (v.type === 'number' || v.type === 'boolean') return String(v.value);
  if (v.type === 'function') return 'fn ' + String(v.description || '').replace(/\s+/g, ' ').slice(0, 40);
  return (v.subtype ? v.subtype + ':' : '') + String(v.description || v.className || v.type).slice(0, 50); };
const GROUP = `function(){
  const find = (o, name) => Object.getOwnPropertySymbols(o).find(s => s.description === name);
  let kEvents, kComposite, kSources, kTimeout, n = 0, composite = 0, timeouts = 0, aborted = 0, noListener = 0, errors = 0, lastError = null;
  const groups = new Map();
  const visit = sig => { n += 1; try {
    if (!kEvents) kEvents = find(sig, 'kEvents'); if (!kComposite) kComposite = find(sig, 'kComposite'); if (!kSources) kSources = find(sig, 'kSourceSignals'); if (!kTimeout) kTimeout = find(sig, 'kTimeout');
    const isComposite = sig[kComposite] === true, isTimeout = sig[kTimeout] === true;
    if (isComposite) composite += 1; if (isTimeout) timeouts += 1; if (sig.aborted) aborted += 1;
    let srcAll = 0, srcAlive = 0; const set = kSources && sig[kSources]; if (set) for (const ref of set) { srcAll += 1; if (ref.deref() !== undefined) srcAlive += 1; }
    const root = sig[kEvents] && sig[kEvents].get('abort'); let h = root && root.next, any = false;
    while (h) { any = true; let l = h.listener; if (l && typeof l.deref === 'function' && typeof l !== 'function') l = l.deref();
      const key = (isComposite ? 'C ' : isTimeout ? 'T ' : 'P ') + (typeof l === 'function' ? Function.prototype.toString.call(l).replace(/\\s+/g, ' ').slice(0, 150) : typeof l);
      let g = groups.get(key); if (!g) groups.set(key, g = { count: 0, srcAll: 0, srcAlive: 0, noLiveSource: 0 });
      g.count += 1; g.srcAll += srcAll; g.srcAlive += srcAlive; if (srcAlive === 0) g.noLiveSource += 1; h = h.next; }
    if (!any) noListener += 1;
  } catch (e) { errors += 1; lastError = String(e && e.message); } };
  if (typeof this.forEach === 'function') this.forEach(visit); else for (const sig of this) visit(sig);
  const top = [...groups.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 30).map(e => ({ key: e[0], ...e[1] }));
  return JSON.stringify({ size: this.size, n, composite, timeouts, aborted, noListener, errors, lastError, groups: groups.size, top });
}`;
const SAMPLE = `function(key, want){
  const find = (o, name) => Object.getOwnPropertySymbols(o).find(s => s.description === name);
  let kEvents, kComposite, kTimeout; const out = []; let seen = 0;
  const visit = sig => { if (out.length >= want) return; try {
    if (!kEvents) kEvents = find(sig, 'kEvents'); if (!kComposite) kComposite = find(sig, 'kComposite'); if (!kTimeout) kTimeout = find(sig, 'kTimeout');
    const isComposite = sig[kComposite] === true, isTimeout = sig[kTimeout] === true;
    const root = sig[kEvents] && sig[kEvents].get('abort'); let h = root && root.next;
    while (h) { let l = h.listener; if (l && typeof l.deref === 'function' && typeof l !== 'function') l = l.deref();
      const k = (isComposite ? 'C ' : isTimeout ? 'T ' : 'P ') + (typeof l === 'function' ? Function.prototype.toString.call(l).replace(/\\s+/g, ' ').slice(0, 150) : typeof l);
      if (k === key) { seen += 1; if (seen % 97 === 1 && out.length < want) out.push(l); } h = h.next; }
  } catch {} };
  if (typeof this.forEach === 'function') this.forEach(visit); else for (const sig of this) visit(sig);
  return out;
}`;
try {
  const fn = await send('Runtime.evaluate', { expression: 'AbortSignal.timeout', objectGroup: G, returnByValue: false });
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false, generatePreview: false });
  const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  if (!scopes) throw new Error('no [[Scopes]] on AbortSignal.timeout');
  const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false });
  let setId = null;
  for (const s of sl.result || []) {
    const d = (s.value && s.value.description) || '';
    if (!s.value || !s.value.objectId || /^Global/.test(d)) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false });
    const hit = (sv.result || []).find(v => v.name === 'gcPersistentSignals');
    console.log('scope', d, (sv.result || []).length, 'vars', hit ? '-> gcPersistentSignals ' + show(hit.value) : '');
    if (hit && hit.value && hit.value.objectId) { setId = hit.value.objectId; break; }
  }
  if (!setId) throw new Error('gcPersistentSignals not found');
  const t1 = Date.now();
  const r = await send('Runtime.callFunctionOn', { objectId: setId, functionDeclaration: GROUP, returnByValue: true, objectGroup: G });
  if (r.exceptionDetails) throw new Error('group: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
  const g = JSON.parse(r.result.value);
  console.log(`gcPersistentSignals size ${g.size} (walk ${Date.now() - t1} ms): composite ${g.composite}, timeout ${g.timeouts}, aborted ${g.aborted}, noListener ${g.noListener}, errors ${g.errors} ${g.lastError || ''}, listener kinds ${g.groups}`);
  for (const t of g.top) console.log(String(t.count).padStart(7), 'noLiveSource', String(t.noLiveSource).padStart(6), 'src', t.srcAlive + '/' + t.srcAll, '|', t.key);
  for (let k = 0; k < Math.min(groupsToSample, g.top.length) && perGroup > 0; k += 1) {
    console.log(`\n##### group ${k}: ${g.top[k].count} x ${g.top[k].key.slice(0, 110)}`);
    const arr = await send('Runtime.callFunctionOn', { objectId: setId, functionDeclaration: SAMPLE, arguments: [{ value: g.top[k].key }, { value: perGroup }], returnByValue: false, objectGroup: G });
    const els = await send('Runtime.getProperties', { objectId: arr.result.objectId, ownProperties: true, generatePreview: false });
    for (const el of (els.result || []).filter(e => /^\d+$/.test(e.name))) {
      const fp = await send('Runtime.getProperties', { objectId: el.value.objectId, ownProperties: false, generatePreview: false });
      const loc = (fp.internalProperties || []).find(p => p.name === '[[FunctionLocation]]');
      console.log('  sample', el.name, 'location', loc && loc.value && loc.value.value ? `script ${loc.value.value.scriptId} line ${loc.value.value.lineNumber + 1} col ${loc.value.value.columnNumber}` : '?');
      const sc = (fp.internalProperties || []).find(p => p.name === '[[Scopes]]'); if (!sc) continue;
      const scl = await send('Runtime.getProperties', { objectId: sc.value.objectId, ownProperties: true, generatePreview: false });
      for (const s of scl.result || []) {
        const d = (s.value && s.value.description) || '';
        if (!s.value || !s.value.objectId || /^(Global|Module|Script)/.test(d)) continue;
        const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false });
        console.log('    scope', d, (sv.result || []).length, 'vars:', (sv.result || []).slice(0, 60).map(v => v.name + '=' + show(v.value)).join(' | ').slice(0, 1800));
      }
    }
  }
} catch (e) { console.log('ERROR', e.message); }
finally {
  try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {}
  clearTimeout(timer); console.log('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200);
}
