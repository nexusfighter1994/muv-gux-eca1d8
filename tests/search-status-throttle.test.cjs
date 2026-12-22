'use strict';
// Tests for node/search-status-throttle.cjs (plain node, no dependencies).
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const M = require(process.env.MOD || path.join(__dirname, '..', 'node', 'search-status-throttle.cjs'));

let pass = 0;
const t = async (name, fn) => { try { await fn(); pass += 1; console.log('ok   ' + name); } catch (e) { console.log('FAIL ' + name + ': ' + (e && e.stack || e)); process.exitCode = 1; } };

function fakeClient(answer) {
  const calls = [];
  const client = { name: 'search', request: async function (p, o) { calls.push([p, o && o.method, this]); return typeof answer === 'function' ? answer(p, o) : answer; } };
  return { client, calls };
}

(async () => {
  let clock = 1000;
  const now = () => clock;
  await t('status of a running task is reused for processingMs, then asked again', async () => {
    const { client, calls } = fakeClient({ status: 'processing' });
    const s = M.createState({ processingMs: 2000, waitingMs: 5000 });
    const un = M.wrapRequest(client, s, { now });
    assert.strictEqual((await client.request('/api/tasks/a1/status')).status, 'processing');
    clock += 1000; await client.request('/api/tasks/a1/status');
    clock += 999; await client.request('/api/tasks/a1/status');
    assert.strictEqual(calls.length, 1);
    clock += 1; await client.request('/api/tasks/a1/status');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(s.served, 2); assert.strictEqual(s.passed, 2);
    assert.strictEqual(calls[0][2], client, 'this kept');
    un();
  });
  await t('queued task uses waitingMs; tasks are kept apart', async () => {
    const { client, calls } = fakeClient(p => ({ status: p.includes('q1') ? 'pending' : 'processing' }));
    const s = M.createState({ processingMs: 2000, waitingMs: 5000 });
    M.wrapRequest(client, s, { now });
    await client.request('/api/tasks/q1/status'); await client.request('api/tasks/p1/status');
    clock += 3000;
    await client.request('/api/tasks/q1/status'); await client.request('api/tasks/p1/status');
    assert.deepStrictEqual(calls.map(c => c[0]), ['/api/tasks/q1/status', 'api/tasks/p1/status', 'api/tasks/p1/status']);
  });
  await t('final answers and errors are never reused', async () => {
    let n = 0;
    const { client, calls } = fakeClient(() => { n += 1; if (n === 2) throw new Error('boom'); return { status: n === 1 ? 'processing' : 'completed' }; });
    const s = M.createState({ processingMs: 2000 });
    M.wrapRequest(client, s, { now });
    await client.request('/api/tasks/f1/status');
    clock += 2500;
    await assert.rejects(client.request('/api/tasks/f1/status'), /boom/);
    assert.strictEqual((await client.request('/api/tasks/f1/status')).status, 'completed');
    assert.strictEqual((await client.request('/api/tasks/f1/status')).status, 'completed');
    assert.strictEqual(calls.length, 4); assert.strictEqual(s.errors, 1); assert.strictEqual(s.served, 0);
  });
  await t('other requests pass unchanged (POST search, results, cancel, health)', async () => {
    const { client, calls } = fakeClient({ status: 'processing', task_id: 'x' });
    const s = M.createState({});
    M.wrapRequest(client, s, { now });
    await client.request('/api/search/images', { method: 'POST', body: {} });
    await client.request('/api/tasks/x/results'); await client.request('/api/tasks/x/results');
    await client.request('/api/tasks/x/status', { method: 'DELETE' }); await client.request('/api/tasks/x/status', { method: 'DELETE' });
    await client.request('/health');
    assert.strictEqual(calls.length, 6); assert.strictEqual(s.statusCalls, 0);
  });
  await t('off and aborted signal ask the search app', async () => {
    const { client, calls } = fakeClient({ status: 'processing' });
    const s = M.createState({});
    M.wrapRequest(client, s, { now });
    await client.request('/api/tasks/o1/status');
    s.enabled = false; await client.request('/api/tasks/o1/status');
    s.enabled = true;
    const ac = new AbortController(); ac.abort();
    await client.request('/api/tasks/o1/status', { signal: ac.signal });
    assert.strictEqual(calls.length, 3);
  });
  await t('uninstall restores; double wrap refused; prune drops old entries', async () => {
    const { client } = fakeClient({ status: 'processing' });
    const orig = client.request;
    const s = M.createState({});
    const un = M.wrapRequest(client, s, { now });
    assert.throws(() => M.wrapRequest(client, s, { now }), /already/);
    await client.request('/api/tasks/z1/status');
    clock += 200000; assert.strictEqual(s.prune(), 0);
    assert.ok(un()); assert.strictEqual(client.request, orig);
  });
  await t('knob file sets values and switch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-')), file = path.join(dir, 'k.json');
    fs.writeFileSync(file, JSON.stringify({ enabled: false, processingMs: 3000, waitingMs: 99999999 }));
    const s = M.createState({});
    const stop = M.watchKnob(s, { fs, file, intervalMs: 3600000 });
    stop();
    assert.strictEqual(s.enabled, false); assert.strictEqual(s.processingMs, 3000); assert.strictEqual(s.waitingMs, 5000);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  console.log(pass + ' passed' + (process.exitCode ? ', FAILURES' : ''));
})();
