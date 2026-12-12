'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const validation = require('../node/home-motion-validation.cjs');
const dispatch = require('../node/home-motion-dispatch.cjs');

test('both current validation callbacks are eligible; unknown callbacks are not', () => {
  const sources = fs.readFileSync(path.join(__dirname, '../home-motion-validation-install.py'),'utf8');
  const callbacks = [
    ()=>__vfCustom.validateHomeMotion(t,{compositionHtml:o.html,assets:o.assets,fps:ONe,resolution:ocr,onStatus:ru().checkpointHeartbeat},n,Fn()),
    async()=>W8()?{valid:!0,issues:[]}:__vfCustom.validateHomeMotion(t,{compositionHtml:n.html,assets:n.assets,fps:ONe,resolution:ocr,onStatus:ru().checkpointHeartbeat},r,Fn())
  ];
  for (const fn of callbacks) {
    assert.ok(sources.includes(String(fn)));
    assert.equal(validation.isCallback(fn),true);
    assert.equal(dispatch.renderOnly(fn,false),true);
    assert.equal(validation.isCallback(String(fn).replace('Fn()', 'other()')),false);
  }
  assert.equal(validation.isCallback(()=>t(r)),false);
});
