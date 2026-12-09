// vf-custom:camera-bulk-tunnels-v1 (2026-11-29): routing of the camera render POST over the bulk SSH tunnels.
// Run inside the server tree: node --test tests/home-camera-bulk.test.mjs   (CLI path via VF_CAMERA_CLI, default ../node/)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';

const cliPath = process.env.VF_CAMERA_CLI || fileURLToPath(new URL('../node/home-camera-cli.mjs', import.meta.url));
const {MAIN_PORT, BULK_PORTS, BULK_KNOB, parseBulkKnob, createBulkRoute, neverConnected, sendOverBulk} = await import(pathToFileURL(cliPath));
const source = fs.readFileSync(cliPath, 'utf8');
const refused = () => Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'})});
const reset = () => Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('read ECONNRESET'), {code: 'ECONNRESET'})});

test('constants name the real tunnels', () => {
  assert.equal(MAIN_PORT, 18191);
  assert.deepEqual([...BULK_PORTS], [18391, 18491, 18591]);
  assert.equal(BULK_KNOB, '/data/runtime/vf-camera-bulk.json');
});

test('knob: no file, broken file and empty object mean all bulk ports', () => {
  for (const text of ['', '{', 'null', '{}', '{"enabled":true}', '{"ports":"x"}'])
    assert.deepEqual(parseBulkKnob(text), {enabled: true, ports: [18391, 18491, 18591]}, text);
});

test('knob: off switch, subset, unknown ports', () => {
  assert.deepEqual(parseBulkKnob('{"enabled":false}'), {enabled: false, ports: []});
  assert.deepEqual(parseBulkKnob('{"enabled":false,"ports":[18391]}'), {enabled: false, ports: []});
  assert.deepEqual(parseBulkKnob('{"ports":[18591,18391,18591]}'), {enabled: true, ports: [18591, 18391]});
  assert.deepEqual(parseBulkKnob('{"ports":[18191,22,"18391",18491.5]}'), {enabled: false, ports: []});
  assert.deepEqual(parseBulkKnob('{"ports":[]}'), {enabled: false, ports: []});
});

test('route start is random per process and always inside the list', () => {
  const cfg = parseBulkKnob('');
  assert.equal(createBulkRoute(cfg, () => 0).next, 0);
  assert.equal(createBulkRoute(cfg, () => 0.5).next, 1);
  assert.equal(createBulkRoute(cfg, () => 0.999999).next, 2);
  assert.equal(createBulkRoute(cfg, () => 1).next, 0);
  assert.deepEqual(createBulkRoute({enabled: false, ports: []}).ports, []);
});

test('each send takes the next bulk port; the main tunnel is not used while a bulk port answers', async () => {
  const route = createBulkRoute(parseBulkKnob(''), () => 0.5), used = [];
  for (let i = 0; i < 6; i++) {
    const {port, response} = await sendOverBulk(route, async port => { used.push(port); return {status: 503}; });
    assert.equal(response.status, 503); assert.equal(port, used.at(-1));
  }
  assert.deepEqual(used, [18491, 18591, 18391, 18491, 18591, 18391]);
});

test('knob off: only the main tunnel', async () => {
  const route = createBulkRoute(parseBulkKnob('{"enabled":false}')), used = [];
  for (let i = 0; i < 3; i++) await sendOverBulk(route, async port => { used.push(port); return {status: 200}; });
  assert.deepEqual(used, [18191, 18191, 18191]);
});

test('a refused connect moves on, is remembered, and ends at the main tunnel', async () => {
  const route = createBulkRoute(parseBulkKnob(''), () => 0), used = [];
  const down = new Set([18391]);
  const send = async port => { used.push(port); if (down.has(port)) throw refused(); return {status: 200, port}; };
  assert.equal((await sendOverBulk(route, send)).port, 18491);
  assert.deepEqual(used, [18391, 18491]);
  assert.deepEqual([...route.dead], [18391]);
  used.length = 0;
  assert.equal((await sendOverBulk(route, send)).port, 18591);
  assert.equal((await sendOverBulk(route, send)).port, 18491);
  assert.deepEqual(used, [18591, 18491]);            // the dead port is not asked again
  down.add(18491); down.add(18591); used.length = 0;
  assert.equal((await sendOverBulk(route, send)).port, 18191);
  assert.equal((await sendOverBulk(route, send)).port, 18191);
  assert.deepEqual(used.filter(port => port === 18191).length, 2);
  assert.deepEqual([...route.dead].sort(), [18391, 18491, 18591]);
});

test('a refused main tunnel is the caller\'s error', async () => {
  const route = createBulkRoute(parseBulkKnob(''), () => 0);
  await assert.rejects(sendOverBulk(route, async () => { throw refused(); }), /fetch failed/);
});

test('an error after the connection existed is never repeated on another tunnel', async () => {
  const route = createBulkRoute(parseBulkKnob(''), () => 0), used = [];
  await assert.rejects(sendOverBulk(route, async port => { used.push(port); throw reset(); }), /fetch failed/);
  assert.deepEqual(used, [18391]);
  assert.equal(route.dead.size, 0);
  const abort = Object.assign(new Error('This operation was aborted'), {name: 'AbortError', code: 20});
  used.length = 0;
  await assert.rejects(sendOverBulk(route, async port => { used.push(port); throw abort; }), /aborted/);
  assert.equal(used.length, 1);
});

test('neverConnected: connect-phase codes only', () => {
  assert.equal(neverConnected(refused()), true);
  assert.equal(neverConnected(Object.assign(new Error('x'), {code: 'UND_ERR_CONNECT_TIMEOUT'})), true);
  assert.equal(neverConnected(Object.assign(new TypeError('fetch failed'), {cause: new AggregateError(
    [Object.assign(new Error('a'), {code: 'ECONNREFUSED'}), Object.assign(new Error('b'), {code: 'ENETUNREACH'})])})), true);
  assert.equal(neverConnected(Object.assign(new TypeError('fetch failed'), {cause: new AggregateError(
    [Object.assign(new Error('a'), {code: 'ECONNREFUSED'}), Object.assign(new Error('b'), {code: 'ETIMEDOUT'})])})), false);
  for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
    assert.equal(neverConnected(Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error(code), {code})})), false, code);
  assert.equal(neverConnected(new Error('plain')), false);
  assert.equal(neverConnected(null), false);
});

test('real fetch: a closed local port is reported as never connected', async () => {
  let error = null;
  try { await fetch('http://127.0.0.1:59999/', {method: 'POST', body: 'x'.repeat(100000), signal: AbortSignal.timeout(5000)}); } catch (e) { error = e; }
  assert.ok(error);
  assert.equal(neverConnected(error), true, String(error?.cause?.code));
});

test('the request body, the health check and the cancel stay as they were', () => {
  assert.match(source, /endpoint:'http:\/\/10\.0\.3\.1:18191'/);                      // hook endpoint (health, cancel) unchanged
  assert.match(source, /payload\.operation='native-camera-nvenc-v1';payload\.render=request\.render;/);
  assert.match(source, /isPost\?\(await sendOverBulk\(route,port=>\{renderPort=port;const routed=new URL\(target\);routed\.port=String\(port\);return fetch\(routed,options\);\}\)\)\.response:await fetch\(target,options\)/);
  assert.equal(source.split('await sendOverBulk(').length - 1, 1);                   // only the render POST is rerouted
  assert.match(source, /gpuPolicy:'nvenc-high-qp14-v1'/);
});
