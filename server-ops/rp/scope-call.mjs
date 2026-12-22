// scope-call.mjs (2026-12-20): calls a function file with module-scope values of the live API as arguments, WITHOUT
// breakpoints: plain CDP Runtime calls only (evaluate, getProperties on the [[Scopes]] of __vfSchedulerLane,
// callFunctionOn). `this` = the first named value; the rest are passed as arguments in order; primitives by value.
// usage (inside the container): node scope-call.mjs <port> <name,name,...> <file.js> [jsonArg]
//   file.js holds one function expression: function(b, c, ..., jsonArg) { ...; return <JSON-able> }
import fs from 'node:fs';
const [port, names, file, extra] = [Number(process.argv[2] || 9229), String(process.argv[3] || '').split(','), process.argv[4], process.argv[5]];
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 120000);
const G = 'vf-scope-call'; const t0 = Date.now();
try {
  const fn = await send('Runtime.evaluate', { expression: 'globalThis.__vfSchedulerLane', objectGroup: G, returnByValue: false });
  if (!fn.result || fn.result.type !== 'function') throw new Error('__vfSchedulerLane is not a function');
  const props = await send('Runtime.getProperties', { objectId: fn.result.objectId, ownProperties: false, generatePreview: false, objectGroup: G });
  const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
  const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false, objectGroup: G });
  let vars = null;
  for (const s of sl.result || []) {
    if (!s.value || !s.value.objectId || /^Global/.test(s.value.description || '')) continue;
    const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false, objectGroup: G });
    const m = new Map((sv.result || []).map(v => [v.name, v.value]));
    if (names.every(n => m.has(n))) { vars = m; break; }
  }
  if (!vars) throw new Error('scope with ' + names.join(',') + ' not found');
  const arg = v => (v && v.objectId ? { objectId: v.objectId } : { value: v ? v.value : undefined });
  const first = vars.get(names[0]);
  if (!first || !first.objectId) throw new Error(names[0] + ' is not an object: ' + JSON.stringify(first).slice(0, 200));
  const args = names.slice(1).map(n => arg(vars.get(n)));
  if (extra !== undefined) args.push({ value: JSON.parse(extra) });
  const r = await send('Runtime.callFunctionOn', { objectId: first.objectId, functionDeclaration: fs.readFileSync(file, 'utf8'), arguments: args, returnByValue: true, awaitPromise: true, objectGroup: G });
  console.log(r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 600) : JSON.stringify(r.result.value));
} catch (e) { console.log('ERROR', e.message); }
finally {
  try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {}
  clearTimeout(timer); console.error('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200);
}
