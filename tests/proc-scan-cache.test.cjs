'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {
  createProcScan, readProcTable, readProcTableAsync, readPss, readPssAsync,
  PAGE_BYTES, PSS_CACHE_MAX, DEFAULT_TABLE_TTL_MS, DEFAULT_PSS_TTL_MS,
} = require('../node/proc-scan-cache.cjs');

function fakeFs(procs, { pss = {}, holdPss = false } = {}) {
  const reads = { dirSync: 0, dirAsync: 0, statSync: 0, statAsync: 0, pssSync: 0, pssAsync: 0 };
  const heldResolvers = [];
  function formatStat(pidStr) {
    const { ppid, rss, comm = 'node' } = procs[pidStr];
    const fields = ['S', ppid, 0, 0, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, 0, 100, 1000, rss];
    return `${pidStr} (${comm}) ${fields.join(' ')} 0 0`;
  }
  return {
    reads, heldResolvers,
    releaseAll() { while (heldResolvers.length > 0) heldResolvers.shift()(); },
    readdirSync(p) { assert.equal(p, '/proc'); reads.dirSync++; return [...Object.keys(procs), 'self', 'meminfo']; },
    readFileSync(p) {
      const m = p.match(/^\/proc\/(\d+)\/(stat|smaps_rollup)$/);
      if (!m || !procs[m[1]]) throw Object.assign(Error('ENOENT'), { code: 'ENOENT' });
      if (m[2] === 'smaps_rollup') { reads.pssSync++; if (pss[m[1]] == null) throw Error('EACCES'); return `Rss: 1 kB\nPss:   ${pss[m[1]]} kB\n`; }
      reads.statSync++;
      return formatStat(m[1]);
    },
    promises: {
      async readdir(p) { assert.equal(p, '/proc'); reads.dirAsync++; return [...Object.keys(procs), 'self', 'meminfo']; },
      async readFile(p) {
        const m = p.match(/^\/proc\/(\d+)\/(stat|smaps_rollup)$/);
        if (!m || !procs[m[1]]) throw Object.assign(Error('ENOENT'), { code: 'ENOENT' });
        if (m[2] === 'smaps_rollup') {
          reads.pssAsync++;
          if (holdPss) await new Promise((r) => heldResolvers.push(r));
          if (pss[m[1]] == null) throw Error('EACCES');
          return `Rss: 1 kB\nPss:   ${pss[m[1]]} kB\n`;
        }
        reads.statAsync++;
        return formatStat(m[1]);
      },
    },
  };
}

test('table matches native layout (sync & async): pid, ppid, rss pages x 4096; odd comm names', async () => {
  const fs = fakeFs({ 10: { ppid: 1, rss: 100 }, 11: { ppid: 10, rss: 50, comm: 'chrome (renderer) x' } });
  const expected = [{ pid: 10, ppid: 1, rssBytes: 100 * PAGE_BYTES }, { pid: 11, ppid: 10, rssBytes: 50 * PAGE_BYTES }];
  assert.deepEqual(readProcTable(fs), expected);
  assert.deepEqual((await readProcTableAsync(fs)).sort((a, b) => a.pid - b.pid), expected);
  assert.equal(readProcTable({ readdirSync() { throw Error('no proc'); } }), null);
});

test('table does 1 initial sync seed, hits for 2s TTL, refreshes async SWR after expiry', async () => {
  let t = 1000;
  const procs = { 10: { ppid: 1, rss: 100 }, 11: { ppid: 10, rss: 50 } };
  const fs = fakeFs(procs);
  const scan = createProcScan({ now: () => t, fsImpl: fs });

  const a = scan.table();
  assert.equal(a.length, 2);
  assert.equal(fs.reads.dirSync, 1);
  assert.equal(fs.reads.dirAsync, 0);

  t += 1999;
  assert.equal(scan.table(), a);
  assert.equal(fs.reads.dirSync, 1);

  procs[12] = { ppid: 10, rss: 25 };
  t += 1;
  assert.equal(scan.table(), a);
  assert.equal(fs.reads.dirSync, 1);
  await scan.flush();
  assert.equal(fs.reads.dirAsync, 1);
  assert.equal(scan.table().length, 3);

  t -= 5000;
  scan.table();
  await scan.flush();
  assert.equal(fs.reads.dirAsync, 2);
  assert.equal(fs.reads.dirSync, 1);
});

test('PSS helpers match native: kB to bytes, unreadable -> null', async () => {
  const fs = fakeFs({ 10: { ppid: 1, rss: 1 } }, { pss: { 10: 2048 } });
  assert.equal(readPss(10, fs), 2048 * 1024);
  assert.equal(readPss(99, fs), null);
  assert.equal(await readPssAsync(10, fs), 2048 * 1024);
  assert.equal(await readPssAsync(99, fs), null);
});

test('PSS never calls readFileSync, uses async SWR with 15s default TTL', async () => {
  let t = 5000;
  const pss = { 10: 100, 11: 7 };
  const fs = fakeFs({ 10: { ppid: 1, rss: 1 }, 11: { ppid: 10, rss: 1 } }, { pss });
  const scan = createProcScan({ now: () => t, fsImpl: fs });

  assert.equal(DEFAULT_TABLE_TTL_MS, 2000);
  assert.equal(DEFAULT_PSS_TTL_MS, 15000);
  assert.equal(scan.pss(10), null);
  assert.equal(fs.reads.pssSync, 0);
  await scan.flush();
  assert.equal(scan.pss(10), 100 * 1024);

  pss[10] = 300; t += 14999;
  assert.equal(scan.pss(10), 100 * 1024);
  assert.equal(fs.reads.pssAsync, 1);

  t += 1;
  assert.equal(scan.pss(10), 100 * 1024);
  await scan.flush();
  assert.equal(scan.pss(10), 300 * 1024);

  delete pss[10]; t += 15000;
  assert.equal(scan.pss(10), 300 * 1024);
  await scan.flush();
  assert.equal(scan.pssCacheSize(), 0);
  assert.equal(scan.pss(10), null);
  await scan.flush();
  assert.equal(fs.reads.pssSync, 0);
});

test('PSS dedupes in-flight pids and caps concurrent async reads at 8', async () => {
  let t = 1000;
  const procs = {}, pss = {};
  for (let pid = 1; pid <= 15; pid++) { procs[pid] = { ppid: 1, rss: 10 }; pss[pid] = pid * 10; }
  const fs = fakeFs(procs, { pss, holdPss: true });
  const scan = createProcScan({ now: () => t, fsImpl: fs });

  assert.equal(scan.pss(1), null);
  assert.equal(scan.pss(1), null);
  assert.equal(scan.pss(1), null);
  assert.equal(fs.reads.pssAsync, 1);
  assert.equal(scan.pssStats.deduped, 2);

  for (let pid = 2; pid <= 15; pid++) assert.equal(scan.pss(pid), null);
  assert.equal(scan.pssInFlightSize(), 8);
  assert.equal(fs.reads.pssAsync, 8);
  assert.equal(scan.pssStats.capped, 7);
  assert.equal(fs.reads.pssSync, 0);

  fs.releaseAll();
  await scan.flush();
  assert.equal(scan.pssInFlightSize(), 0);
  for (let pid = 1; pid <= 8; pid++) assert.equal(scan.pss(pid), pid * 10 * 1024);
  assert.equal(scan.pss(9), null);
  fs.releaseAll();
  await scan.flush();
  assert.equal(scan.pss(9), 90 * 1024);
});

test('PSS cache stays bounded at PSS_CACHE_MAX', async () => {
  let t = 0;
  const procs = {}, pss = {};
  for (let pid = 1; pid <= PSS_CACHE_MAX + 50; pid++) { procs[pid] = { ppid: 1, rss: 1 }; pss[pid] = pid; }
  const fs = fakeFs(procs, { pss });
  const scan = createProcScan({ maxConcurrentPss: 64, now: () => t, fsImpl: fs });
  for (let s = 1; s <= PSS_CACHE_MAX + 50; s += 64) {
    for (let pid = s; pid < s + 64 && pid <= PSS_CACHE_MAX + 50; pid++) { t += 1; scan.pss(pid); }
    await scan.flush();
  }
  assert.ok(scan.pssCacheSize() <= PSS_CACHE_MAX, `cache size ${scan.pssCacheSize()}`);
  assert.equal(fs.reads.pssSync, 0);
});

test('shared export used by native hook is cached reader', () => {
  const mod = require('../node/proc-scan-cache.cjs');
  assert.equal(typeof mod.procScanPss, 'function');
  assert.equal(globalThis.__vfProcScan, mod.shared);
  assert.equal(mod.procScanPss(-1), null);
});

test('installer wires both native hooks once; drift is fatal', () => {
  const py = `import importlib.util,sys
spec=importlib.util.spec_from_file_location('m',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
src='function Xva(){if(q5t)return q5t();if(process.platform==="linux"){let e=Vva();if(e)return e}return Yva()}function Wva(e){if(SOn)return SOn(e);if(q5t||process.platform!=="linux")return null;try{let r=z5t.readFileSync(\`/proc/\${e}/smaps_rollup\`,"utf8")}catch{return null}}var MOn=P(()=>{qte=null,Hve=null,q5t=null,SOn=null;Fva.subscribe(Uva,e=>{})});'
out=m.patch_node(src);assert m.patch_node(out)==out
assert 'q5t=__vfCustom.procScanTable??null,SOn=__vfCustom.procScanPss??null;' in out, out
try:
    m.patch_node(src.replace('if(q5t||process','if(x5t||process'));raise SystemExit('drift accepted')
except RuntimeError: pass
print('ok')`;
  assert.match(execFileSync('python', ['-c', py, path.join(__dirname, '..', 'proc-scan-cache-install.py')], { encoding: 'utf8' }), /ok/);
});
