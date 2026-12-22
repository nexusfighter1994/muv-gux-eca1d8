// Read-only (2026-12-22): V8 CPU profile of the API main thread; prints the longest stretches without an idle moment and what filled them.
//   node cpustall.mjs [seconds] [min stretch ms]
const secs = Number(process.argv[2] || 60), MIN = Number(process.argv[3] || 1200);
const t = (await (await fetch('http://127.0.0.1:9229/json/list')).json())[0]; if (!t?.webSocketDebuggerUrl) { console.log('no target'); process.exit(1); }
const ws = new WebSocket(t.webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data), p = pend.get(m.id); if (!p) return; pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); };
await new Promise(r => { ws.onopen = r; }); const kill = setTimeout(() => { console.log('timeout'); process.exit(2); }, (secs + 60) * 1000);
await call('Profiler.enable'); await call('Profiler.setSamplingInterval', { interval: 2000 }); await call('Profiler.start');
await new Promise(r => setTimeout(r, secs * 1000)); const { profile } = await call('Profiler.stop'); await call('Profiler.disable'); clearTimeout(kill);
const nodes = new Map(profile.nodes.map(n => [n.id, n])), parent = new Map(); for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
const short = u => String(u).replace(/^file:\/\//, '').replace('/app/server/dist/', '').replace('node:internal/', 'ni/').replace('/app/', '');
const key = n => `${n.callFrame.functionName || '(anon)'} ${short(n.callFrame.url)}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber + 1}`;
const idle = s => nodes.get(s).callFrame.functionName === '(idle)';
profile.samples.splice(0, 1500); profile.timeDeltas.splice(0, 1500); // the first seconds are the profiler starting
let at = profile.startTime, runs = [], cur = null, busy = 0, all = 0;
profile.samples.forEach((s, i) => { const d = profile.timeDeltas[i] || 0; at += d; all += d;
  if (idle(s)) { cur = null; return; } busy += d; if (!cur) runs.push(cur = { from: at - d, ms: 0, s: new Map() }); cur.ms += d / 1000; cur.s.set(s, (cur.s.get(s) || 0) + d / 1000); });
console.log(new Date().toISOString(), 'busy', (100 * busy / all).toFixed(1) + '%', 'stretches >=', MIN, 'ms:', runs.filter(r => r.ms >= MIN).length);
for (const r of runs.sort((a, b) => b.ms - a.ms).slice(0, 5)) {
  if (r.ms < MIN) break; const incl = new Map(), self = new Map(); const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  for (const [s, v] of r.s) { add(self, key(nodes.get(s)), v); const seen = new Set(); for (let c = s; c != null; c = parent.get(c)) { const k = key(nodes.get(c)); if (!seen.has(k)) { seen.add(k); add(incl, k, v); } } }
  const top = (m, n, f = () => true) => [...m].filter(([k]) => f(k)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `   ${Math.round(v)} ms ${k.slice(0, 150)}`).join('\n');
  console.log(`-- ${Math.round(r.ms)} ms at +${((r.from - profile.startTime) / 1e6).toFixed(1)} s\n  inclusive\n${top(incl, 14, k => /index\.mjs|vf-custom|render\/|garbage|libsql|sqlite/.test(k))}\n  self\n${top(self, 6)}`);
  const [big] = [...r.s].sort((a, b) => b[1] - a[1]); const chain = []; for (let c = big[0]; c != null; c = parent.get(c)) chain.push(key(nodes.get(c)).slice(0, 90)); console.log(`  biggest single stack ${Math.round(big[1])} ms: ` + chain.slice(0, 9).join(" < "));
}
process.exit(0);
