// ui/vf-segment-rate.js: what the display shows (view), run with a minimal DOM stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const el = () => ({ style: {}, append() {}, addEventListener() {}, setAttribute() {} });
globalThis.window = globalThis;
globalThis.document = { createElement: el, querySelector: () => null, addEventListener() {}, hidden: true, body: { append() {} } };
globalThis.localStorage = { getItem: () => null, setItem() {} };
const realInterval = globalThis.setInterval; globalThis.setInterval = () => 0;
new Function(fs.readFileSync(new URL('../ui/vf-segment-rate.js', import.meta.url), 'utf8'))();
globalThis.setInterval = realInterval;
const view = globalThis.__vfSegmentRate.view, at = 1797880000;
const d = (m10, prev10 = m10, m30 = m10) => ({ at, m10, prev10, m30, hist: [m10] });

test('colours: green from 12, yellow from 8, red below', () => {
  assert.equal(view(d(12), at).color, '#4ade80'); assert.equal(view(d(11.9), at).color, '#facc15');
  assert.equal(view(d(8), at).color, '#facc15'); assert.equal(view(d(7.9), at).color, '#f87171');
});
test('arrow needs a real change', () => {
  assert.equal(view(d(13, 12.5), at).trend, '→'); assert.equal(view(d(16, 12), at).trend, '↑'); assert.equal(view(d(9, 12), at).trend, '↓');
});
test('old data is grey and says so', () => {
  const v = view(d(15), at + 301); assert.equal(v.color, '#8A8375'); assert.match(v.sub, /^Stand /); assert.equal(v.trend, '');
  assert.equal(view(d(15), at + 299).sub, '30 min: 15,0');
});
test('no or broken data shows nothing', () => { for (const x of [null, {}, { at }, { m10: 3 }]) assert.equal(view(x, at), null); });
