'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../node/surplus-model-keys.cjs');

const cfg = over => () => ({ ...M.THIRD_DEFAULTS, ...over });
const deep = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash', modelOverridden: true, effort: 'high' };
const luna = { provider: 'surplus', id: 'surplus', model: 'gpt-5.6-luna', effort: 'medium' };
const cli = { provider: 'cli-proxy', id: 'cliProxy', model: 'gpt-6.1-sol' };

test('knob defaults and validation', () => {
  assert.deepEqual(M.readThirdKnob('x', () => { throw Error('ENOENT'); }), M.THIRD_DEFAULTS);
  assert.deepEqual(M.THIRD_DEFAULTS, { enabled: true, retries: 3, minWaitSec: 10, maxWaitSec: 20 });
  assert.deepEqual(M.readThirdKnob('x', () => '{"enabled":false,"retries":2,"minWaitSec":1,"maxWaitSec":3}'), { enabled: false, retries: 2, minWaitSec: 1, maxWaitSec: 3 });
  assert.deepEqual(M.readThirdKnob('x', () => '{"retries":99,"minWaitSec":30,"maxWaitSec":5}'), { enabled: true, retries: 3, minWaitSec: 30, maxWaitSec: 30 });
});

test('a third-key copy of the first Surplus leg goes in front; the rest of the route is unchanged', () => {
  const chain = [deep, luna, cli];
  const out = M.withThirdKeyLeg(chain, { hasThird: () => true, settings: cfg({}) });
  assert.equal(out.length, 4);
  assert.deepEqual(out[0], { ...deep, surplusKey: 'third', surplusSmart: 'flash' }); // v24: the first paid leg asks the live price plan first
  assert.deepEqual(out.slice(1), chain);
  assert.equal(M.withThirdKeyLeg(out, { hasThird: () => true, settings: cfg({}) }), out, 'never twice');
  assert.equal(M.withThirdKeyLeg([cli], { hasThird: () => true, settings: cfg({}) }).length, 1, 'no Surplus in the route: untouched');
  assert.equal(M.withThirdKeyLeg(chain, { hasThird: () => false, settings: cfg({}) }), chain, 'no key file: untouched');
  assert.equal(M.withThirdKeyLeg(chain, { hasThird: () => true, settings: cfg({ enabled: false }) }), chain, 'switched off');
  const marked = M.withThirdKeyLeg([{ ...deep, surplusKey: 'configured', priceGateBypass: true }], { hasThird: () => true, settings: cfg({}) });
  assert.equal(marked[0].surplusKey, 'third');
  assert.equal(marked[0].priceGateBypass, undefined);
  // with the configured-key round of v2: third first, then the old route incl. the configured round
  const both = M.withConfiguredKeyRound([deep, cli], { hasRuncrate: () => false, hasTokenharbor: () => false, hasCphydrogen: () => false, hasCpgemini38: () => false, hasNumesflash: () => false, hasNumesergo: () => false, hasVultr: () => false, hasVultrpaid: () => false, hasCheapllm: () => false, hasFreepi: () => false, hasFreemodel: () => false, hasLlmtr: () => false, hasOpenference: () => false, hasKey: () => true, hasDs1017: () => false, hasThird: () => true, hasFourth: () => false, hasFifth: () => false, settings: cfg({}) });
  assert.deepEqual(both.map(l => l.surplusKey || '-'), ['third', '-', 'configured', '-']);
});

test('requests inside the third scope use the third key for any Surplus model; others keep their keys', async () => {
  const seen = [];
  const req = M.wrapSurplusRequest(async args => { seen.push(args.apiKey); return 'ok'; },
    { readKey: () => 'inf_deepseekkey000000000000', readThird: () => 'inf_thirdkey00000000000000' });
  await M.keyScope.run({ surplusKey: 'third' }, () => req({ provider: 'surplus', apiKey: 'inf_configured000000000', payload: { model: 'gpt-5.6-luna' } }));
  await req({ provider: 'surplus', apiKey: 'inf_configured000000000', payload: { model: 'deepseek-v4.1-flash' } });
  await req({ provider: 'surplus', apiKey: 'inf_configured000000000', payload: { model: 'gpt-5.6-luna' } });
  assert.deepEqual(seen, ['inf_thirdkey00000000000000', 'inf_deepseekkey000000000000', 'inf_configured000000000']);
  const noKey = M.wrapSurplusRequest(async () => 'x', { readKey: () => null, readThird: () => null });
  await assert.rejects(M.keyScope.run({ surplusKey: 'third' }, () => noKey({ provider: 'surplus', payload: { model: 'x' } })), { code: 'surplus_third_key_missing' });
});

function attemptHarness(outcomes, over = {}) {
  const waits = [], calls = [];
  const attempt = M.wrapAttempt(async () => {
    calls.push(M.keyScope.getStore()?.surplusKey || null);
    const o = outcomes.shift();
    if (o instanceof Error) throw o;
    return o;
  }, { settings: cfg(over), wait: async ms => { waits.push(ms); }, random: () => 0.5 });
  return { attempt, waits, calls };
}
const http = (status, extra = {}) => Object.assign(Error('HTTP ' + status), { code: 'http_' + status, detail: { status }, ...extra });

test('third leg: 1 try + 3 retries with random waits, then a neutral non-retryable hand-over', async () => {
  const before = M.thirdStats.exhausted;
  const h = attemptHarness([http(503), http(429, { detail: { status: 429, retryAfter: 30 } }), http(502), http(500)]);
  const err = await h.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }).catch(e => e);
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.every(k => k === 'third'));
  assert.deepEqual(h.waits, [15000, 15000, 15000], 'random wait inside 10-20 s between tries');
  assert.equal(err.code, 'surplus_third_key_exhausted');
  assert.equal(err.noRetry, true);
  assert.equal(err.detail, undefined, 'no HTTP status / quota detail -> no model cooldown in the native loop');
  assert.equal(M.thirdStats.exhausted, before + 1);
});

test('third leg succeeds on a retry; other legs pass straight through', async () => {
  const h = attemptHarness([http(503), 'answer']);
  assert.equal(await h.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), 'answer');
  assert.equal(h.calls.length, 2);
  assert.equal(h.waits.length, 1);
  const p = attemptHarness(['plain']);
  assert.equal(await p.attempt({ spec: deep, opts: {} }), 'plain');
  assert.deepEqual(p.calls, [null]);
  const c = attemptHarness(['conf']);
  assert.equal(await c.attempt({ spec: { ...deep, surplusKey: 'configured' }, opts: {} }), 'conf');
  assert.deepEqual(c.calls, ['configured']);
});

test('aborts and pauses pass through at once; a missing key stops after one try', async () => {
  const ab = attemptHarness([Object.assign(Error('stop'), { code: 'aborted' })]);
  await assert.rejects(ab.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), { code: 'aborted' });
  assert.equal(ab.calls.length, 1);
  const pr = attemptHarness([Object.assign(Error('pause'), { pauseRun: true })]);
  await assert.rejects(pr.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), e => e.pauseRun === true);
  const mk = attemptHarness([Object.assign(Error('no key'), { code: 'surplus_third_key_missing' })]);
  await assert.rejects(mk.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), { code: 'surplus_third_key_exhausted' });
  assert.equal(mk.calls.length, 1);
  assert.equal(mk.waits.length, 0);
  const r0 = attemptHarness([http(503)], { retries: 0 });
  await assert.rejects(r0.attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), { code: 'surplus_third_key_exhausted' });
  assert.equal(r0.calls.length, 1);
});

// v4: fourth key after the 98 % key, per-key knobs
test('order: third (98 %) then fourth, then the unchanged route', () => {
  const out = M.withExtraKeyLegs([deep, luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}), pipeline: 'scripts' });
  assert.deepEqual(out.map(l => l.surplusKey || l.provider), ['third', 'fourth', 'fifth', 'surplus', 'surplus', 'cli-proxy']);
  assert.equal(out[1].model, 'deepseek-v4.1-flash');
  const onlyFourth = M.withExtraKeyLegs([deep, cli], { has: id => id === 'fourth', settings: cfg({}) });
  assert.deepEqual(onlyFourth.map(l => l.surplusKey || l.provider), ['fourth', 'surplus', 'cli-proxy']);
  const fourthOff = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: id => ({ ...M.EXTRA_DEFAULTS, enabled: id === 'third' }) });
  assert.deepEqual(fourthOff.map(l => l.surplusKey || l.provider), ['third', 'surplus', 'cli-proxy']);
  assert.equal(M.withExtraKeyLegs(out, { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}) }), out, 'never twice');
});

test('per-key retries: third 0 (one try), fourth 3 with random waits; each on its own key', async () => {
  const seen = [];
  const req = M.wrapSurplusRequest(async args => { seen.push(args.apiKey); throw Object.assign(Error('404'), { code: 'http_404', detail: { status: 404 } }); },
    { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const waits = [];
  const settings = id => ({ ...M.EXTRA_DEFAULTS, retries: id === 'third' ? 0 : 3, minWaitSec: 2, maxWaitSec: 5 });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model } }), { settings, wait: async ms => { waits.push(ms); }, random: () => 0 });
  await assert.rejects(attempt({ spec: { ...deep, surplusKey: 'third' }, opts: {} }), { code: 'surplus_third_key_exhausted' });
  await assert.rejects(attempt({ spec: { ...deep, surplusKey: 'fourth' }, opts: {} }), { code: 'surplus_fourth_key_exhausted' });
  assert.deepEqual(seen, ['inf_thirdkey0000000000000000', 'inf_fourthkey0000000000000000', 'inf_fourthkey0000000000000000',
    'inf_fourthkey0000000000000000', 'inf_fourthkey0000000000000000']);
  assert.deepEqual(waits, [2000, 2000, 2000]);
  assert.ok(M.extraStats.fourth.exhausted >= 1);
});

test('v5: fifth key after the fourth, own key, own knob', async () => {
  assert.deepEqual(M.EXTRA_KEYS.map(k => k.id), ['cheapllm', 'vultr', 'runcrate', 'openference', 'freemodel', 'llmtr', 'vultrpaid', 'ds1017', 'cphydrogen', 'cpgemini38', 'numesflash', 'numesergo', 'third', 'tokenharbor', 'freepi', 'fourth', 'fifth', 'munito', 'apinex', 'beatapi', 'experiential', 'megaseek', 'sandbase', 'tokenrouter', 'tenstorrent', 'zro']);
  const out = M.withConfiguredKeyRound([deep, cli], { hasRuncrate: () => false, hasTokenharbor: () => false, hasCphydrogen: () => false, hasCpgemini38: () => false, hasNumesflash: () => false, hasNumesergo: () => false, hasVultr: () => false, hasVultrpaid: () => false, hasCheapllm: () => false, hasFreepi: () => false, hasFreemodel: () => false, hasLlmtr: () => false, hasOpenference: () => false, hasKey: () => false, hasDs1017: () => false, hasThird: () => false, hasFourth: () => true, hasFifth: () => true, settings: cfg({}) });
  assert.deepEqual(out.map(l => l.surplusKey || l.provider), ['fourth', 'fifth', 'surplus', 'cli-proxy']);
  const seen = [];
  const req = M.wrapSurplusRequest(async args => { seen.push(args.apiKey); return 'served'; }, { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model } }), { settings: cfg({}), wait: async () => {}, random: () => 0 });
  assert.equal(await attempt({ spec: { ...deep, surplusKey: 'fifth' }, opts: {} }), 'served');
  assert.deepEqual(seen, ['inf_fifthkey0000000000000000']);
  assert.ok(M.extraStats.fifth.ok >= 1);
});

test('v6: Luna chains start with DeepSeek V4.1 Flash 1017 on its own key; vision chains are untouched', async () => {
  const lunaXhigh = { ...luna, effort: 'xhigh' };
  const out = M.withExtraKeyLegs([lunaXhigh, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}) });
  assert.deepEqual(out.map(l => l.surplusKey || l.provider), ['ds1017', 'third', 'fourth', 'fifth', 'surplus', 'cli-proxy']);
  assert.equal(out[0].model, 'deepseek-v4.1-flash-1017');
  assert.equal(out[0].modelOverridden, true);
  assert.equal(out[0].effort, 'xhigh', 'same effort as the Luna leg');
  assert.equal(out[1].model, 'gpt-5.6-luna', 'the other extra keys stay on Luna');
  assert.equal(out[4], lunaXhigh, 'the old route follows unchanged');
  const text = M.withExtraKeyLegs([deep, luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}), pipeline: 'scripts' });
  assert.equal(text.some(l => l.surplusKey === 'ds1017'), false, 'DeepSeek-first text chains get no 1017 leg (v7: vision ones do)');
  const off = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: id => ({ ...M.EXTRA_DEFAULTS, enabled: id !== 'ds1017' }) });
  assert.equal(off[0].surplusKey, 'third', 'knob enabled false switches it off');
  const noKey = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'ds1017' && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}) });
  assert.equal(noKey[0].surplusKey, 'third', 'no key file: no leg');
  // 1 try + 3 retries on its own key, then a neutral hand-over
  const seen = [], waits = [];
  const req = M.wrapSurplusRequest(async args => { seen.push([args.apiKey, args.payload.model]); throw Object.assign(Error('503'), { code: 'http_503', detail: { status: 503 } }); },
    { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model } }),
    { settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 2, maxWaitSec: 5 }), wait: async ms => { waits.push(ms); }, random: () => 0 });
  const err = await attempt({ spec: out[0], opts: {} }).catch(e => e);
  assert.equal(err.code, 'surplus_ds1017_key_exhausted');
  assert.equal(err.noRetry, true);
  assert.equal(err.detail, undefined);
  assert.deepEqual(seen, Array(4).fill(['inf_ds1017key0000000000000000', 'deepseek-v4.1-flash-1017']));
  assert.deepEqual(waits, [2000, 2000, 2000]);
});

test('v7: vision chains (DeepSeek first) also start with 1017 on the 95 % key; text pipelines do not', async () => {
  const visionKnown = M.withExtraKeyLegs([deep, luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}), pipeline: 'vision' });
  assert.deepEqual(visionKnown.map(l => l.surplusKey || l.provider), ['ds1017', 'third', 'fourth', 'fifth', 'surplus', 'surplus', 'cli-proxy']);
  assert.equal(visionKnown[0].model, 'deepseek-v4.1-flash-1017');
  assert.equal(visionKnown[0].modelOverridden, true);
  assert.equal(visionKnown[0].effort, 'high', 'same effort as the DeepSeek leg');
  assert.equal(visionKnown[0].surplusVisionOnly, undefined, 'known vision pipeline: no per-request check');
  assert.equal(visionKnown[1].model, 'deepseek-v4.1-flash', 'the 98 % key and the rest of the chain stay as before');
  assert.equal(visionKnown[4], deep);
  const text = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}), pipeline: 'scripts' });
  assert.equal(text.some(l => l.surplusKey === 'ds1017'), false);
  const unknown = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}) });
  assert.equal(unknown[0].surplusKey, 'ds1017');
  assert.equal(unknown[0].surplusVisionOnly, true, 'pipeline unknown (pinned routes): checked per request');
  const lunaUnknown = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: cfg({}) });
  assert.equal(lunaUnknown[0].surplusVisionOnly, undefined, 'Luna text chains keep the plain 1017 leg');
  const configured = M.withConfiguredKeyRound([deep, cli], { hasRuncrate: () => false, hasTokenharbor: () => false, hasCphydrogen: () => false, hasCpgemini38: () => false, hasNumesflash: () => false, hasNumesergo: () => false, hasVultr: () => false, hasVultrpaid: () => false, hasCheapllm: () => false, hasFreepi: () => false, hasFreemodel: () => false, hasLlmtr: () => false, hasOpenference: () => false, hasKey: () => true, hasDs1017: () => true, hasThird: () => true, hasFourth: () => true, hasFifth: () => true, settings: cfg({}), pipeline: 'vision' });
  assert.deepEqual(configured.map(l => (l.surplusKey || l.provider) + ':' + l.model),
    ['ds1017:deepseek-v4.1-flash-1017', 'third:deepseek-v4.1-flash', 'fourth:deepseek-v4.1-flash', 'fifth:deepseek-v4.1-flash',
      'surplus:deepseek-v4.1-flash', 'configured:deepseek-v4.1-flash', 'cli-proxy:gpt-6.1-sol']);
  // vision-only leg: text payload -> no request, instant neutral hand-over; image payload -> request on the ds1017 key
  const seen = [], waits = [];
  let fail = 0;
  const req = M.wrapSurplusRequest(async args => {
    seen.push([args.apiKey, args.payload.model]);
    if (fail > 0) { fail--; throw Object.assign(Error('404'), { code: 'http_404', detail: { status: 404 } }); }
    return 'served';
  }, { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: args.payload }),
    { settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 2, maxWaitSec: 5 }), wait: async ms => { waits.push(ms); }, random: () => 0 });
  const runsBefore = M.extraStats.ds1017.runs;
  const textPayload = { model: 'deepseek-v4.1-flash-1017', messages: [{ role: 'user', content: 'hi' }] };
  const err = await attempt({ spec: unknown[0], opts: {}, payload: textPayload }).catch(e => e);
  assert.equal(err.code, 'surplus_ds1017_key_exhausted');
  assert.equal(err.noRetry, true);
  assert.equal(err.detail, undefined);
  assert.deepEqual(seen, [], 'no request for a text payload');
  assert.deepEqual(waits, [], 'no waiting either');
  assert.equal(M.extraStats.ds1017.runs, runsBefore, 'skips do not count as runs');
  assert.ok(M.extraStats.ds1017.notVision >= 1);
  const imgPayload = { model: 'deepseek-v4.1-flash-1017', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA' } }] }] };
  fail = 2;
  assert.equal(await attempt({ spec: unknown[0], opts: {}, payload: imgPayload }), 'served', 'image payload: retried on the 95 % key until served');
  assert.deepEqual(seen, Array(3).fill(['inf_ds1017key0000000000000000', 'deepseek-v4.1-flash-1017']));
  assert.deepEqual(waits, [2000, 2000]);
  // a known-vision leg (no marker) never checks the payload
  seen.length = 0;
  assert.equal(await attempt({ spec: visionKnown[0], opts: {}, payload: textPayload }), 'served');
  assert.equal(seen.length, 1);
});

test('v10: knob vision:false drops the 1017 leg from vision chains only; Luna text chains keep it', () => {
  const per = over => id => ({ ...M.THIRD_DEFAULTS, ...(id === 'ds1017' ? over : {}) });
  const off = per({ vision: false });
  const vision = M.withExtraKeyLegs([deep, luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: off, pipeline: 'vision' });
  assert.deepEqual(vision.map(l => l.surplusKey || l.provider), ['third', 'fourth', 'fifth', 'surplus', 'surplus', 'cli-proxy']);
  assert.equal(vision[0].model, 'deepseek-v4.1-flash');
  const unknown = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: off });
  assert.equal(unknown.some(l => l.surplusKey === 'ds1017'), false, 'pipeline unknown: no vision-only 1017 leg either');
  const text = M.withExtraKeyLegs([luna, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: off });
  assert.equal(text[0].surplusKey, 'ds1017', 'Luna-first text chains keep 1017');
  assert.equal(text[0].model, 'deepseek-v4.1-flash-1017');
  const on = M.withExtraKeyLegs([deep, cli], { has: id => !['munito', 'apinex', 'beatapi', 'experiential', 'zro', 'tenstorrent', 'megaseek', 'sandbase', 'tokenrouter'].includes(id) && id !== 'openference' && id !== 'runcrate' && id !== 'tokenharbor' && id !== 'cphydrogen' && id !== 'cpgemini38' && id !== 'numesflash' && id !== 'numesergo' && id !== 'vultr' && id !== 'vultrpaid' && id !== 'cheapllm' && id !== 'freepi' && id !== 'freemodel' && id !== 'llmtr', settings: per({ vision: true }), pipeline: 'vision' });
  assert.equal(on[0].surplusKey, 'ds1017', 'vision:true (or absent) = v7 behaviour');
  assert.equal(M.readExtraKnob('x', () => '{"vision": false}').vision, false);
  assert.equal(M.readExtraKnob('x', () => '{"vision": "no"}').vision, undefined, 'only booleans count');
});

test('v8: every 1017 request gets at least a 64K output budget; others unchanged; requests are traced', async () => {
  const seen = [];
  const req = M.wrapSurplusRequest(async args => { seen.push(args.payload); return 'served'; }, { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const p1017 = { model: 'deepseek-v4.1-flash-1017', max_tokens: 16384, messages: [] };
  assert.equal(await M.keyScope.run({ surplusKey: 'ds1017' }, () => req({ provider: 'surplus', payload: p1017, jobId: 'abcdef12-xyz', kind: 'brollSegmentScorerFrames' })), 'served');
  assert.equal(seen[0].max_tokens, 65536);
  assert.equal(p1017.max_tokens, 16384, 'caller payload not mutated');
  await req({ provider: 'surplus', payload: { model: 'deepseek-v4.1-flash-1017', max_tokens: 100000 } });
  assert.equal(seen[1].max_tokens, 100000, 'larger budgets stay');
  await req({ provider: 'surplus', payload: { model: 'deepseek-v4.1-flash-1017' } });
  assert.equal(seen[2].max_tokens, undefined, 'no limit set: none added');
  await req({ provider: 'surplus', payload: { model: 'gpt-6-luna', max_tokens: 2000 } });
  assert.equal(seen[3].max_tokens, 2000, 'other models unchanged');
  assert.equal(M.withTokenFloor({ payload: { model: 'deepseek-v4.1-flash-1017', max_completion_tokens: 8 } }).payload.max_completion_tokens, 65536);
  const t = M.requestTrace.filter(r => r.job === 'abcdef12').at(-1);
  assert.ok(t && t.ok === true && t.key === 'ds1017' && t.model === 'deepseek-v4.1-flash-1017' && t.kind === 'brollSegmentScorerFrames' && t.t1 >= t.t0);
  const bad = M.wrapSurplusRequest(async () => { throw Object.assign(Error('x'), { code: 'http_503' }); }, { readKey: () => null });
  await bad({ provider: 'surplus', payload: { model: 'gpt-6-luna' }, jobId: 'ffff0000' }).catch(() => {});
  assert.equal(M.requestTrace.at(-1).err, 'http_503');
  const other = M.wrapSurplusRequest(async () => 'x', { readKey: () => null });
  const before = M.requestTrace.length;
  await other({ provider: 'openrouter', payload: { model: 'm' } });
  assert.equal(M.requestTrace.length, before, 'non-Surplus requests are not traced');
});

test('v15c: a "no seller above the minimum" miss hands over at once, but the key is NOT skipped - the next call asks again', async () => {
  let clock = 1_000_000;
  const calls = [];
  let mode = 'market';
  const req = M.wrapSurplusRequest(async args => {
    calls.push(args.payload.model);
    if (mode === 'market') throw Object.assign(Error('rejected'), { code: 'http_404', detail: { status: 404, body: '{"error":{"code":"minimum_discount_not_met","message":"No marketplace sellers currently meet the minimum 95% estimated discount"}}' } });
    if (mode === 'sellers') throw Object.assign(Error('rejected'), { code: 'http_503', detail: { status: 503, body: '{"error":{"code":"no_healthy_sellers"}}' } });
    if (mode === 'other') throw Object.assign(Error('boom'), { code: 'http_500', detail: { status: 500, body: 'upstream' } });
    return 'served';
  }, { readKey: () => null, readExtra: id => 'inf_' + id + 'key0000000000000000' });
  const waits = [];
  const attempt = M.wrapAttempt(args => req({ provider: 'surplus', payload: { model: args.spec.model, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }] } }),
    { settings: () => ({ ...M.EXTRA_DEFAULTS, retries: 3, minWaitSec: 0.5, maxWaitSec: 1 }), wait: async ms => { waits.push(ms); }, random: () => 0, now: () => clock });
  const spec = { provider: 'surplus', id: 'surplus', model: 'deepseek-v4.1-flash-1017', modelOverridden: true, surplusKey: 'ds1017' };
  M.marketDry.clear();
  const e1 = await attempt({ spec, opts: {} }).catch(e => e);
  assert.equal(e1.code, 'surplus_ds1017_key_exhausted');
  assert.equal(calls.length, 1, 'market miss: one request, no retries');
  assert.deepEqual(waits, []);
  const e2 = await attempt({ spec, opts: {} }).catch(e => e);
  assert.equal(e2.code, 'surplus_ds1017_key_exhausted');
  assert.equal(calls.length, 2, 'v15c: the very next call asks the key again (no 60 s skip)');
  const other = await attempt({ spec: { ...spec, surplusKey: 'fourth', model: 'gpt-6-luna' }, opts: {} }).catch(e => e);
  assert.equal(calls.length, 3, 'another key+model is not affected');
  clock += 1000; mode = 'sellers';
  await attempt({ spec, opts: {} }).catch(() => {});
  assert.equal(calls.length, 4, 'one second later the key is tried again; 503 no_healthy_sellers is a market miss too (no retries)');
  clock += 1000; mode = 'other'; waits.length = 0;
  await attempt({ spec, opts: {} }).catch(() => {});
  assert.equal(calls.length, 8, 'other errors keep 1 try + 3 retries');
  assert.equal(waits.length, 3);
  clock += 1; mode = 'ok';
  assert.equal(await attempt({ spec, opts: {} }), 'served', 'a non-market failure does not block the key');
  assert.equal(M.isMarketMiss(Object.assign(Error('x'), { code: 'http_404', detail: { status: 404, body: 'model not found' } })), false);
  assert.equal(other.code, 'surplus_fourth_key_exhausted');
});
