// node boot-hot-installs.test.mjs <installer.py>   (vf-custom:boot-hot-installs-v1)
// Runs the appended block against stand-in bundle names in child processes: waits for lazy values and the sheet
// gate, then binds; knob off; guard mismatch; leaderboard wrapper serves the cache and passes {fresh:true}.
// Needs /app/server/dist/vf-custom/frame-batch.cjs (run inside the vidforge container or with the same path).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const py = fs.readFileSync(process.argv[2] || new URL('../boot-hot-installs-install.py', import.meta.url), 'utf8');
const BLOCK = py.split("BLOCK = r'''")[1].split("'''")[0];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bhi-'));
let n = 0;

function run(name, prelude, after, { lxSrc = '".frame-${o}-${u}.jpg" maxEdge:r=640' } = {}) {
  const file = path.join(dir, name + '.mjs');
  fs.writeFileSync(file, `
var Lx=function Lx(){return ${JSON.stringify(lxSrc)}},mKe=function mKe(){return "plain"},Je=async a=>a,GQt,WQt,xZ,I2,R2,J6n,hKe,Mht=null;
function K$e({fresh:e=!1}={}){/* vf-custom:leaderboard-dirty-floor-v1 */ globalThis.__computed=(globalThis.__computed||0)+1; Mht={value:{n:globalThis.__computed},at:Date.now()}; return Mht.value /* fresh:e=!1 */}
${prelude}
${BLOCK}
${after}
`);
  return JSON.parse(execFileSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000 }).trim().split('\n').pop());
}

const lazy = `setTimeout(()=>{GQt=e=>["scale=min("+e,",iw):min("+e,",ih):force_original_aspect_ratio=decrease"].join(String.fromCharCode(92));
WQt=t=>Array.from({length:t},(_, i)=>i);xZ=Object.freeze(["-pix_fmt","yuvj420p","-strict","unofficial"]);I2=640;R2=360;
J6n=["0_0","640_0"].join("|");hKe="FRAME_EXTRACT_EMPTY"},1500);
setTimeout(()=>{const prev=mKe;mKe=function gated(){/* extractFrame */return prev()}},3000);`;
const report = `setTimeout(async()=>{const a=await K$e(),b=await K$e(),c=await K$e({fresh:true});
console.log(JSON.stringify({s:globalThis.__vfBootHotInstalls,fb:!!globalThis.__vfFrameBatch,lxWrapped:Lx.name!=="Lx",
lb:globalThis.__vfLeaderboardDaily&&{served:globalThis.__vfLeaderboardDaily.served,passed:globalThis.__vfLeaderboardDaily.passed},a,b,c}))},7000);`;

{ // waits for the lazy values and the gated sheet, then installs both
  const r = run('ok', lazy, report);
  assert.match(r.s.frameBatch, /^installed /); assert.match(r.s.leaderboardDaily, /^installed leaderboard-daily-v1/);
  assert.ok(r.fb); assert.ok(r.lxWrapped); assert.ok(r.s.polls >= 2, 'must have waited');
  assert.deepEqual(r.a, r.b); assert.equal(r.lb.served, 1); assert.equal(r.lb.passed, 2); assert.ok(r.c.n > r.a.n);
  n++;
}
{ // guard mismatch: Lx of another shape stays stock, leaderboard still installs
  const r = run('mismatch', lazy, report, { lxSrc: 'something else' });
  assert.match(r.s.frameBatch, /^ERR Lx is not/); assert.equal(r.fb, false); assert.equal(r.lxWrapped, false);
  assert.match(r.s.leaderboardDaily, /^installed/);
  n++;
}
{ // already installed by a hot run: left alone
  const r = run('already', 'globalThis.__vfFrameBatch={x:1};globalThis.__vfLeaderboardDaily={served:0,passed:0};' + lazy, report);
  assert.equal(r.s.frameBatch, 'already installed'); assert.equal(r.s.leaderboardDaily, 'already installed');
  n++;
}
console.log(`boot-hot-installs tests ok: ${n}`);
