'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const M = require('../node/proxy-hold.cjs');
const T0 = Date.parse('2026-12-13T20:00:00Z'), iso = t => new Date(t).toISOString();
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-')), file = path.join(dir, 'k.json'); let t = T0; const ran = [], purged = [];
  const orig = async lane => { ran.push(lane); return 'ok'; }; let cur = orig;
  const api = M.install({ getDispatch: () => cur, setDispatch: f => { cur = f; }, purge: l => purged.push(l), kick: l => cur(l), file, now: () => t, timers: false });
  return { api, file, ran, purged, orig, run: l => cur(l), at: ms => { t = T0 + ms; }, cur: () => cur, write: o => fs.writeFileSync(file, typeof o === 'string' ? o : JSON.stringify(o)), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
test('a hold stops only the two ClipVault lanes and ends by itself', async () => {
  const s = setup();
  await s.run('clipvault'); assert.deepEqual(s.ran, ['clipvault']);
  s.write({ since: iso(T0), until: iso(T0 + 3600e3), reason: '9 healthy' }); s.at(6000); s.api.tick();
  assert.equal(s.api.stats.active, true); assert.equal(s.api.stats.holds, 1);
  for (const l of ['clipvault', 'clipvault_search', 'ffmpeg', 'llm', 'render']) await s.run(l);
  assert.deepEqual(s.ran, ['clipvault', 'ffmpeg', 'llm', 'render']); assert.deepEqual(s.purged, ['clipvault', 'clipvault_search']);
  s.at(3600e3 + 1); s.api.tick(); await new Promise(r => setImmediate(r));
  assert.equal(s.api.stats.active, false); assert.deepEqual(s.ran.slice(4).sort(), ['clipvault', 'clipvault_search'], 'both lanes are started again'); s.done();
});
test('broken, disabled, stale or far too long holds do nothing', () => {
  const s = setup(); const h = o => { s.write(o); return M.readHold(s.file, T0 + 1000); };
  assert.equal(M.readHold(s.file + 'x', T0), null); assert.equal(h('{bad'), null); assert.equal(h({ until: iso(T0 + 9e5) }), null);
  assert.equal(h({ enabled: false, since: iso(T0), until: iso(T0 + 36e5) }), null); assert.equal(h({ since: iso(T0 - 72e5), until: iso(T0) }), null);
  assert.equal(h({ since: iso(T0), until: iso(T0 + 3 * 36e5) }), null, 'longer than two hours'); assert.ok(h({ since: iso(T0), until: iso(T0 + 36e5) })); s.done();
});
test('release by file and uninstall bring the lanes back', async () => {
  const s = setup(); s.write({ since: iso(T0), until: iso(T0 + 36e5) }); s.at(6000); s.api.tick(); await s.run('clipvault'); assert.equal(s.ran.length, 0);
  s.write({ enabled: false }); s.at(12000); s.api.tick(); await new Promise(r => setImmediate(r)); assert.equal(s.ran.length, 2);
  s.api.uninstall(); assert.equal(s.cur(), s.orig); s.done();
});
