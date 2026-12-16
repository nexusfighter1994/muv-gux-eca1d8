'use strict';
// Run with: node --test tests/clipvault-search-hold.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const H = require(path.join(__dirname, '..', 'node', 'clipvault-search-hold.cjs'));
// The bundle's own reading (xVn with default 3, range 0..100) and its open decision (SVn: n <= 0 never opens).
const threshold = env => { const v = Number(env[H.NAME]); return env[H.NAME] == null || String(env[H.NAME]).trim() === '' || !Number.isFinite(v) ? 3 : Math.max(0, Math.min(100, v)); };
const opens = (env, consecutive) => { const n = threshold(env); return !(n <= 0 || consecutive < n); };

test('sets the threshold to 0 when the environment does not set it, so the search pause never opens', () => {
  const env = {};
  assert.deepStrictEqual(H.apply(env), { version: H.VERSION, name: H.NAME, value: '0', source: 'clipvault-search-hold.cjs' });
  assert.strictEqual(env[H.NAME], '0');
  for (const n of [1, 3, 10, 100]) assert.strictEqual(opens(env, n), false);
});
test('an explicit environment value wins (the way back is env 3)', () => {
  for (const v of ['3', '10', '0']) { const env = { [H.NAME]: v }; assert.strictEqual(H.apply(env).source, 'environment'); assert.strictEqual(env[H.NAME], v); }
  assert.strictEqual(opens({ [H.NAME]: '3' }, 3), true);
  const blank = { [H.NAME]: '  ' }; H.apply(blank); assert.strictEqual(blank[H.NAME], '0');
});
test('without this module the bundle default opens the pause after 3 timeouts in a row', () => {
  assert.strictEqual(opens({}, 2), false); assert.strictEqual(opens({}, 3), true);
});
