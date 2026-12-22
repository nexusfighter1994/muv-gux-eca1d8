// Read-only: short V8 CPU profile of the API main thread with the heaviest call stacks and, for chosen functions,
// who calls them (2026-11-30). Same capture as cpuprof.mjs.
//   node cpuprof2.mjs [seconds] [focus name ...]
const secs = Number(process.argv[2] || 15);
const focus = process.argv.slice(3).length ? process.argv.slice(3) : ['emitInitNative', 'B5i', 'O5i', 'socketOnData', 'writevGeneric', '(garbage collector)'];
const list = await (await fetch('http://127.0.0.1:9229/json/list')).json();
const t = list[0]; if (!t || !t.webSocketDebuggerUrl) { console.log('no target'); process.exit(1); }
const ws = new WebSocket(t.webSocketDebuggerUrl); let id = 0; const pend = new Map();
const call = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = ev => { const m = JSON.parse(ev.data); const p = pend.get(m.id); if (!p) return; pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); };
ws.onerror = e => { console.log('ws error', e && e.message); process.exit(3); };
await new Promise(r => { ws.onopen = r; });
const kill = setTimeout(() => { console.log('timeout'); process.exit(2); }, (secs + 90) * 1000);
// cpuprof3 (2026-12-20): inclusive and self time per function and per file, to find what fills the main thread.
await call("Profiler.enable"); await call("Profiler.setSamplingInterval", { interval: 1000 }); await call("Profiler.start");
await new Promise(r => setTimeout(r, secs * 1000));
const { profile } = await call("Profiler.stop"); await call("Profiler.disable"); clearTimeout(kill);
const nodes = new Map(profile.nodes.map(n => [n.id, n])); const parent = new Map();
for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
const self = new Map(); let total = 0;
profile.samples.forEach((s, i) => { const d = profile.timeDeltas[i] || 0; total += d; self.set(s, (self.get(s) || 0) + d); });
const short = url => String(url).replace("file:///app/server/dist/", "").replace("/app/server/dist/", "").replace("node:internal/", "ni/").replace("file:///app/", "");
const key = n => `${n.callFrame.functionName || "(anon)"} ${short(n.callFrame.url)}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber + 1}`;
const incl = new Map(), selfF = new Map(), file = new Map(), fileSelf = new Map();
for (const [nid, d] of self) {
  const chain = []; let cur = nid; while (cur != null) { chain.push(nodes.get(cur)); cur = parent.get(cur); }
  const seen = new Set(), seenF = new Set();
  for (const n of chain) { const k = key(n); if (!seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) || 0) + d); }
    const f = short(n.callFrame.url) || "(native)"; if (!seenF.has(f)) { seenF.add(f); file.set(f, (file.get(f) || 0) + d); } }
  selfF.set(key(chain[0]), (selfF.get(key(chain[0])) || 0) + d);
  const f0 = short(chain[0].callFrame.url) || "(native:" + (chain[0].callFrame.functionName || "?") + ")"; fileSelf.set(f0, (fileSelf.get(f0) || 0) + d);
}
const pct = v => (100 * v / total).toFixed(1).padStart(5);
const top = (m, n, f = () => true) => [...m].filter(([k]) => f(k)).sort((a, b) => b[1] - a[1]).slice(0, n).forEach(([k, v]) => console.log(pct(v), k.slice(0, 200)));
console.log("total ms", Math.round(total / 1000));
console.log("== self by file"); top(fileSelf, 14);
console.log("== inclusive by file"); top(file, 14, k => k !== "(native)" && !k.startsWith("ni/"));
console.log("== inclusive app functions"); top(incl, 40, k => /index\.mjs|vf-custom|render\//.test(k) && !/runMicrotasks|processTicks/.test(k));
console.log("== self functions"); top(selfF, 20);
process.exit(0);
