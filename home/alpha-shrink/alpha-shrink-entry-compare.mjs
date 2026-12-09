// Runs the pinned entry (worker.mjs) and the wrapper as processes with the same input and compares exit code,
// stdout and stderr. Inputs are refused by the pinned validation, so nothing is rendered.
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const [motionDir, wrapper] = process.argv.slice(2);
const runtimeJson = path.join(motionDir, 'runtime.json');
const alpha = await import(pathToFileURL(path.join(motionDir, 'alpha-worker.mjs')));
const knobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha-shrink-entry-'));
await fs.writeFile(path.join(knobDir, 'alpha-shrink.json'), '{"enabled": true, "targetMb": 116}');
const run = (args, input, env = {}) => new Promise(resolve => {
  const child = cp.spawn(process.execPath, args, {env: {...process.env, ...env}, windowsHide: true});
  let out = '', err = '';
  child.stdout.on('data', b => { out += b; }); child.stderr.on('data', b => { err += b; });
  child.on('close', code => resolve({code, out, err}));
  child.stdin.end(input);
});
const cases = {
  'empty object': '{}',
  'alpha kind, nothing else': JSON.stringify({kind: alpha.KIND}),
  'alpha kind, bad duration': JSON.stringify({kind: alpha.KIND, id: 'x', duration: -1}),
  'opaque, bad fields': JSON.stringify({id: 'x', duration: 3, width: 10}),
  'not json': 'this is not json',
  'unicode body': JSON.stringify({kind: alpha.KIND, id: 'ü'.repeat(70000) + '日本語'}),
};
let same = 0;
for (const [name, body] of Object.entries(cases)) {
  const pinned = await run([path.join(motionDir, 'worker.mjs'), runtimeJson], body);
  const wrapped = await run([wrapper, motionDir, runtimeJson], body, {VF_ALPHA_SHRINK_RUNTIME: knobDir});
  const equal = pinned.code === wrapped.code && pinned.out === wrapped.out && pinned.err === wrapped.err;
  if (equal) same += 1;
  console.log((equal ? 'same  ' : 'DIFF  ') + name + ' | exit ' + pinned.code + '/' + wrapped.code + ' | pinned: ' + JSON.stringify(pinned.err.slice(0, 90)) + (equal ? '' : ' | wrapper: ' + JSON.stringify(wrapped.err.slice(0, 160))));
}
const leftovers = (await fs.readdir(knobDir)).filter(n => n !== 'alpha-shrink.json');
await fs.rm(knobDir, {recursive: true, force: true});
console.log(same + ' of ' + Object.keys(cases).length + ' identical | log lines written for refused inputs: ' + leftovers.length);
