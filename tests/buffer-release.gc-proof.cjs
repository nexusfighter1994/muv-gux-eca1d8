'use strict';
// Stand-alone proof: does releasing a big temporary Buffer explicitly (ArrayBuffer.transfer(0)) stop the
// "external memory pressure" full GCs that dropping it does not? Usage: node detach-test.cjs drop|detach [seconds]
const { PerformanceObserver, constants } = require('node:perf_hooks');
const mode = process.argv[2] || 'drop', secs = Number(process.argv[3] || 30);
let major = 0, majorMs = 0, minor = 0;
new PerformanceObserver(list => { for (const e of list.getEntries()) { const k = e.detail ? e.detail.kind : e.kind; if (k === constants.NODE_PERFORMANCE_GC_MAJOR) { major++; majorMs += e.duration; } else if (k === constants.NODE_PERFORMANCE_GC_MINOR) minor++; } }).observe({ entryTypes: ['gc'] });
const release = buf => { const ab = buf.buffer; if (buf.byteOffset !== 0 || ab.byteLength !== buf.byteLength) return false; ab.transfer(0); return true; };
// 1) accounting drops at once
{ const b = Buffer.allocUnsafe(20 * 1048576); b.fill(7); const m0 = process.memoryUsage().arrayBuffers; const blob = new Blob([b]); const ok = release(b); const m1 = process.memoryUsage().arrayBuffers;
  blob.arrayBuffer().then(ab => { const v = new Uint8Array(ab); console.log(`accounting: released=${ok} arrayBuffers ${(m0 / 1048576).toFixed(1)} -> ${(m1 / 1048576).toFixed(1)} MB, source length now ${b.length}, blob intact=${v.length === 20 * 1048576 && v[0] === 7 && v[v.length - 1] === 7}`); }); }
// 2) long-lived heap ballast so a full GC has something to mark (like the API)
const ballast = []; for (let i = 0; i < 3e6; i++) ballast.push({ i, s: 'x' + i });
const live = []; let made = 0, bytes = 0; const t0 = Date.now();
const tick = () => {
  const size = 2 * 1048576 + (made % 5) * 524288; const b = Buffer.allocUnsafe(size); b[0] = 1; made++; bytes += size;
  live.push([Date.now() + 3000, b]);
  let junk = []; for (let i = 0; i < 20000; i++) junk.push({ a: i }); junk = null; // young garbage, forces scavenges
  while (live.length && live[0][0] <= Date.now()) { const [, old] = live.shift(); if (mode === 'detach') release(old); }
  if (Date.now() - t0 < secs * 1000) setTimeout(tick, 50);
  else setTimeout(() => console.log(`${mode}: ${secs} s, ${made} buffers ${(bytes / 1048576).toFixed(0)} MB | full GCs ${major} (${(majorMs / 1000).toFixed(2)} s pause) | young GCs ${minor} | node ${process.version} v8 ${process.versions.v8}`), 200);
};
setTimeout(tick, 300);
