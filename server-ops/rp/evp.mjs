// plain Runtime.evaluate that waits for a returned promise (no breakpoint); expression = base64 in argv[2], timeout s in argv[3]
const expression = Buffer.from(process.argv[2], 'base64').toString('utf8');
const secs = Number(process.argv[3] || 60);
const list = await (await fetch('http://127.0.0.1:9229/json/list')).json();
const t = list[0]; if (!t || !t.webSocketDebuggerUrl) { console.log('no target'); process.exit(1); }
const ws = new WebSocket(t.webSocketDebuggerUrl);
const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, (secs + 20) * 1000);
ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(timer);
  console.log(m.result && m.result.exceptionDetails ? 'EXC ' + JSON.stringify(m.result.exceptionDetails).slice(0, 900) : (m.result && m.result.result ? (m.result.result.value ?? m.result.result.description) : JSON.stringify(m).slice(0, 800)));
  ws.close(); setTimeout(() => process.exit(0), 200); };
ws.onerror = e => { console.log('ws error', e && e.message); process.exit(3); };
