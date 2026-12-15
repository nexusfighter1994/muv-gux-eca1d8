// round-read.mjs (2026-12-15): reads the closure scopes of lane callbacks that are still alive after their task
// settled. Plain CDP Runtime calls only (evaluate, getProperties, callFunctionOn). No Debugger domain, no pause.
// usage: node round-read.mjs <port> <howMany> [skip] [deep]
const port = Number(process.argv[2] || 9229), many = Number(process.argv[3] || 2), skip = Number(process.argv[4] || 0), deep = process.argv[5] || '';
const pick = process.argv[6] ? new Set(process.argv[6].split(',')) : null;
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(list[0].webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws ' + (e && e.message))); });
let seq = 0; const waiting = new Map();
ws.onmessage = ev => { const m = JSON.parse(ev.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result); } };
const send = (method, params) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 150000);
const G = 'vf-round-read';
const t0 = Date.now();
const show = v => { if (!v) return 'undefined'; if (v.type === 'undefined') return 'undefined'; if (v.subtype === 'null') return 'null';
  if (v.type === 'string') return JSON.stringify(v.value.length > 90 ? v.value.slice(0, 90) + '…(' + v.value.length + ')' : v.value);
  if (v.type === 'number' || v.type === 'boolean') return String(v.value);
  if (v.type === 'function') return 'fn ' + String(v.description || '').replace(/\s+/g, ' ').slice(0, 50);
  return (v.subtype ? v.subtype + ':' : '') + String(v.description || v.className || v.type).slice(0, 60); };
try {
  const arr = await send('Runtime.evaluate', { objectGroup: G, returnByValue: false, expression: `(() => { const S = globalThis.__vfLaneRelease.stats; const alive = [];
    for (const s of S.sample) { if (!s.t1) continue; const f = s.real.deref(); if (f) alive.push({ f, lane: s.lane, t0: s.t0, t1: s.t1 }); }
    alive.sort((a, b) => a.t1 - b.t1); return alive; })()` });
  const id = arr.result.objectId;
  const hist = await send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, objectGroup: G, functionDeclaration: `function(){ const now = Date.now(); const S = globalThis.__vfLaneRelease.stats;
    const pend = {}; for (const s of S.sample) { if (s.t1) continue; const k = s.lane + ' ' + Math.floor((now - s.t0) / 600000) * 10 + 'min' + (s.real.deref() ? '' : ' (collected)'); pend[k] = (pend[k] || 0) + 1; }
    const fin = {}; for (const s of S.sample) { if (!s.t1) continue; const k = s.lane + ' ' + Math.floor((now - s.t1) / 1800000) * 30 + 'min'; const o = fin[k] || (fin[k] = [0, 0]); o[0] += 1; if (s.real.deref()) o[1] += 1; }
    return JSON.stringify({ now: new Date(now).toISOString(), installedAt: S.installedAt, samples: S.sample.length, pending: pend, finishedByAge_total_alive: fin,
      alive: this.map(x => [x.lane, Math.round((now - x.t1) / 60000), Math.round((x.t1 - x.t0) / 1000), Function.prototype.toString.call(x.f).slice(0, 44)]) }); }` });
  const h = JSON.parse(hist.result.value);
  console.log('now', h.now, 'installed', h.installedAt, 'samples', h.samples);
  console.log('pending (never settled) by age:', JSON.stringify(h.pending));
  console.log('finished by age since settle [total, callback alive]:'); for (const k of Object.keys(h.finishedByAge_total_alive).sort((a, b) => a.split(' ')[0].localeCompare(b.split(' ')[0]) || parseInt(a.split(' ')[1]) - parseInt(b.split(' ')[1]))) console.log('  ', k, JSON.stringify(h.finishedByAge_total_alive[k]));
  console.log('alive list [lane, minSinceSettle, taskSec, src]:'); const kinds = {}; for (const a of h.alive) { kinds[a[3]] = (kinds[a[3]] || 0) + 1; } console.log(JSON.stringify(kinds));
  console.log(h.alive.map(a => a[1]).join(' '));
  for (let n = skip; n < Math.min(h.alive.length, skip + many); n += 1) {
    console.log(`\n##### alive[${n}] lane ${h.alive[n][0]} settled ${h.alive[n][1]} min ago, task ${h.alive[n][2]} s`);
    const f = await send('Runtime.callFunctionOn', { objectId: id, returnByValue: false, objectGroup: G, functionDeclaration: 'function(i){return this[i].f}', arguments: [{ value: n }] });
    const props = await send('Runtime.getProperties', { objectId: f.result.objectId, ownProperties: false, generatePreview: false });
    const scopes = (props.internalProperties || []).find(p => p.name === '[[Scopes]]');
    const sl = await send('Runtime.getProperties', { objectId: scopes.value.objectId, ownProperties: true, generatePreview: false });
    for (const s of sl.result || []) {
      const d = (s.value && s.value.description) || '';
      if (!s.value || !s.value.objectId || /^(Global|Module|Script)/.test(d)) { if (!pick) console.log('  scope', d, '(skipped)'); continue; }
      const sv = await send('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true, generatePreview: false });
      if (!pick) console.log('  scope', d, (sv.result || []).length, 'vars');
      const parts = [];
      for (const v of sv.result || []) {
        if (pick && !pick.has(v.name)) continue;
        let txt = show(v.value);
        if (v.value && v.value.subtype === 'promise' && v.value.objectId) {
          const pp = await send('Runtime.getProperties', { objectId: v.value.objectId, ownProperties: true, generatePreview: false });
          const st = (pp.internalProperties || []).find(p => p.name === '[[PromiseState]]'); txt += '<' + (st && st.value && st.value.value) + '>';
        }
        if (deep && v.value && v.value.objectId && deep.split(',').includes(v.name)) {
          const j = await send('Runtime.callFunctionOn', { objectId: v.value.objectId, returnByValue: true, functionDeclaration: `function(){ const seen = new WeakSet(); const cut = (x, d) => { if (x === null || x === undefined) return x; if (typeof x === 'string') return x.length > 120 ? x.slice(0, 120) + '…(' + x.length + ')' : x; if (typeof x === 'function') return 'fn'; if (typeof x !== 'object') return x; if (seen.has(x)) return '~seen'; seen.add(x); if (d > 3) return '{…}';
            if (x instanceof Map) return { __map: [...x.entries()].slice(0, 12).map(e => [cut(e[0], d + 1), cut(e[1], d + 1)]), size: x.size }; if (x instanceof Set) return { __set: [...x].slice(0, 12).map(e => cut(e, d + 1)), size: x.size };
            if (x instanceof Promise) return 'Promise'; if (typeof AbortController !== 'undefined' && x instanceof AbortController) return { __abortController: x.signal.aborted }; if (typeof AbortSignal !== 'undefined' && x instanceof AbortSignal) return { __signal: x.aborted };
            if (Array.isArray(x)) return x.slice(0, 12).map(e => cut(e, d + 1)).concat(x.length > 12 ? ['…' + x.length] : []); const o = {}; let n = 0; for (const k of Object.keys(x)) { if (++n > 40) { o['…'] = Object.keys(x).length; break; } o[k] = cut(x[k], d + 1); } return o; };
            try { return JSON.stringify(cut(this, 0)); } catch (e) { return 'ERR ' + e.message; } }` });
          txt += ' = ' + String(j.result && j.result.value).slice(0, 2500);
        }
        parts.push(v.name + '=' + txt);
      }
      if (parts.length) console.log('   ', parts.join(' | '));
    }
  }
} catch (e) { console.log('ERROR', e.message); }
finally {
  try { await send('Runtime.releaseObjectGroup', { objectGroup: G }); } catch {}
  clearTimeout(timer); console.log('total ' + (Date.now() - t0) + ' ms'); ws.close(); setTimeout(() => process.exit(0), 200);
}
