'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const R = require(path.join(__dirname, '../node/pod-rescue.cjs'));

const on = () => ({ ...R.DEFAULTS, workloads: [...R.DEFAULTS.workloads] });
const tick = () => new Promise(r => setImmediate(r));

// A local lane that only runs work when told to; abort removes a waiter like the app's scheduler does.
function lane() {
  const waiters = [];
  const run = (jobId, l, fn, o = {}) => new Promise((resolve, reject) => {
    const w = { jobId, l, fn, o, resolve, reject };
    if (o.signal) o.signal.addEventListener('abort', () => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(o.signal.reason); } }, { once: true });
    waiters.push(w);
  });
  const grant = async () => { const w = waiters.shift(); try { w.resolve(await w.fn()); } catch (e) { w.reject(e); } };
  return { run, waiters, grant };
}
function native(over = {}) {
  return { free: 0, present: true, spins: [], podFreeSlots() { return this.free; }, podPresent() { return this.present; },
    poolOn: () => true, spinup(j) { this.spins.push(j); }, ...over };
}

test('local completion resolves without the pod', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  const p = r.race({ jobId: 'j', workload: 'animations', runLocal: (s, g) => L.run('j', 'frameshift', g(async () => 'local'), { signal: s }), runPod: () => 'pod' });
  await L.grant();
  assert.equal(await p, 'local');
  assert.equal(r.tick(), 0);
  assert.equal(r.stats().local, 1);
});

test('a free pod slot takes the oldest waiting render; its local wait is removed', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  let podRuns = 0;
  const mk = id => r.race({ jobId: id, workload: 'animations', runLocal: (s, g) => L.run(id, 'frameshift', g(async () => 'local-' + id), { signal: s }), runPod: async () => { podRuns++; return 'pod-' + id; } });
  const a = mk('a'), b = mk('b');
  assert.equal(r.tick(), 0, 'no free slot');
  n.free = 1;
  assert.equal(r.tick(), 1);
  assert.equal(await a, 'pod-a');
  assert.equal(L.waiters.length, 1, 'a left the local queue');
  assert.equal(r.tick(), 0, 'the slot just used settles first');
  await L.grant();
  assert.equal(await b, 'local-b');
  assert.equal(podRuns, 1);
});

test('a render whose callback already started is never moved', async () => {
  const L = lane(), n = native({ free: 5 }), r = R.createRescue(n, { settings: on });
  let release;
  const p = r.race({ jobId: 'j', workload: 'animations', runLocal: (s, g) => L.run('j', 'frameshift', g(() => new Promise(res => { release = res; })), { signal: s }), runPod: () => 'pod' });
  const granting = L.grant();
  await tick();
  assert.equal(r.tick(), 0);
  release('local'); await granting;
  assert.equal(await p, 'local');
});

test('guarded callback keeps the original source and refuses to start after a move', () => {
  const fn = () => 'x';
  const state = { started: false, rescued: false };
  const g = R.guarded(fn, state);
  assert.equal(String(g), String(fn));
  state.rescued = true;
  assert.throws(() => g(), e => e.vfPodRescue === true);
});

test('no pod: one spin-up once enough renders wait, rate-limited', () => {
  let t = 0;
  const n = native({ present: false }), r = R.createRescue(n, { settings: () => ({ ...on(), spinupMinQueued: 2 }), now: () => t });
  const L = lane();
  for (const id of ['a', 'b']) r.race({ jobId: id, workload: 'animations', runLocal: (s, g) => L.run(id, 'frameshift', g(() => 1), { signal: s }), runPod: () => 2 });
  r.tick(); r.tick();
  assert.deepEqual(n.spins, ['a']);
  t += 61000; r.tick();
  assert.equal(n.spins.length, 2);
});

test('rendererLane: the local branch waits through the race and moves to the pod path when a slot frees', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  let podFree = false, remote = false;
  // stand-in for the app's od: pod path if a slot is free, else local run on the given scheduler
  const od = (j, l, label, fn, { scheduler, workload }) => podFree
    ? (remote = true, Promise.resolve(scheduler.run(j, 'gpuFfmpeg', fn)).finally(() => { remote = false; }))
    : scheduler.run(j, l, fn);
  const sched = { run: (j, l, f, o) => l === 'gpuFfmpeg' ? Promise.resolve(f()).then(v => 'pod:' + v) : L.run(j, l, f, o) };
  const wrapped = R.wrapRendererLane(od, r, { isRemote: () => remote });
  const p = wrapped('j', 'frameshift', 'Custom animation', async () => 'frames', { scheduler: sched, workload: 'animations' });
  assert.equal(L.waiters.length, 1);
  podFree = true; n.free = 1;
  assert.equal(r.tick(), 1);
  assert.equal(await p, 'pod:frames');
  assert.equal(L.waiters.length, 0);
  // other workloads pass straight through
  const q = wrapped('k', 'frameshift', 'x', async () => 'c', { scheduler: sched, workload: 'compositions' });
  assert.equal(await q, 'pod:c');
});

test('scheduler wrapper moves only Home Motion native recoveries', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  const sched = { run: (j, l, f, o) => L.run(j, l, f, o) };
  const dxeCalls = [];
  R.wrapRecoveryRun(sched, r, { isRemote: () => true, settings: on, dxe: (j, label, fn) => { dxeCalls.push(j); return fn(); } });
  const plain = sched.run('a', 'frameshift', async () => 'v', { homeKind: 'motion-validation' });
  const rec = sched.run('b', 'frameshift', async () => 'rendered', { homeKind: 'motion-native-recovery' });
  assert.equal(L.waiters.length, 2);
  assert.equal(r.tick(), 0, 'isRemote true at the call means nothing was raced');
  await L.grant(); await L.grant();
  assert.equal(await plain, 'v'); assert.equal(await rec, 'rendered');

  const L2 = lane(), r2 = R.createRescue(native({ free: 1 }), { settings: on });
  const s2 = { run: (j, l, f, o) => l === 'gpuFfmpeg' ? Promise.resolve(f()).then(v => 'pod:' + v) : L2.run(j, l, f, o) };
  let remote = false;
  R.wrapRecoveryRun(s2, r2, { isRemote: () => remote, settings: on, dxe: async (j, label, fn) => { remote = true; try { return await fn(); } finally { remote = false; } } });
  const p = s2.run('c', 'frameshift', async () => 'frames', { homeKind: 'motion-native-recovery' });
  assert.equal(L2.waiters.length, 1);
  assert.equal(r2.tick(), 1);
  assert.equal(await p, 'pod:frames');
  assert.equal(L2.waiters.length, 0);
});

test('settings: defaults, off switch, bounds', () => {
  const s = R.createSettingsReader('/x', () => '{"enabled":false,"tickMs":5,"workloads":["animations"]}', () => 0);
  const v = s();
  assert.equal(v.enabled, false); assert.equal(v.tickMs, R.DEFAULTS.tickMs); assert.deepEqual(v.workloads, ['animations']);
  assert.equal(R.createSettingsReader('/missing', () => { throw Error('no'); }, () => 0)().enabled, true);
});

test('priority entries (Home Motion recoveries) take a free pod slot before older plain waits', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  let t = 0;
  const r2 = R.createRescue(n, { settings: on, now: () => t });
  const mk = (id, priority) => r2.race({ jobId: id, workload: 'animations', priority, runLocal: (s, g) => L.run(id, 'frameshift', g(async () => 'local-' + id), { signal: s }), runPod: async () => 'pod-' + id });
  const old = mk('old', 0); t = 1000; const rec = mk('rec', 1);
  n.free = 1;
  assert.equal(r2.tick(), 1);
  assert.equal(await rec, 'pod-rec');
  await L.grant();
  assert.equal(await old, 'local-old');
  assert.equal(r.stats().registered, 0);
});

test('recoveries: at most localRecoveries take the local path, the rest only wait for a pod and never start locally', async () => {
  const L = lane(), n = native(), r = R.createRescue(n, { settings: on });
  let remote = false;
  const s = { run: (j, l, f, o) => l === 'gpuFfmpeg' ? Promise.resolve(f()).then(v => 'pod:' + v) : L.run(j, l, f, o) };
  R.wrapRecoveryRun(s, r, { isRemote: () => remote, settings: () => ({ ...on(), localRecoveries: 2 }),
    dxe: async (j, label, fn) => { remote = true; try { return await fn(); } finally { remote = false; } } });
  const started = [];
  const mk = id => s.run(id, 'frameshift', async () => { started.push(id); return 'frames-' + id; }, { homeKind: 'motion-native-recovery' });
  const ps = ['a', 'b', 'c', 'd', 'e'].map(mk);
  assert.equal(L.waiters.length, 2, 'only two are queued on the local lane');
  assert.deepEqual(s.run.localStats(), { active: 2, podOnly: 3 });
  // the local lane runs its two; the pod-only ones did not start
  await L.grant(); await L.grant();
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(await ps[0], 'frames-a'); assert.equal(await ps[1], 'frames-b');
  await tick();
  assert.equal(s.run.localStats().active, 0);
  // a pod slot frees: one waiting recovery goes there
  n.free = 1;
  assert.equal(r.tick(), 1);
  assert.equal(await ps[2], 'pod:frames-c');
  // the caller gives up (scope ended): the pod-only wait rejects, nothing ran
  const ac = new AbortController();
  const gone = s.run('z', 'frameshift', async () => { started.push('z'); return 1; }, { homeKind: 'motion-native-recovery', signal: ac.signal });
  ac.abort(new Error('Motion scope ended'));
  await assert.rejects(gone, /Motion scope ended/);
  assert.ok(!started.includes('z'));
});

test('free pod slots follow the app job priority (finish-first) before age', async () => {
  const L = lane(); let t = 0;
  const n = native({ jobPriorities: () => new Map([['old-video', '4|03|x'], ['new-video', '4|07|y']]) });
  const r = R.createRescue(n, { settings: on, now: () => t });
  const mk = (id, job) => r.race({ jobId: job, workload: 'animations', runLocal: (s, g) => L.run(id, 'frameshift', g(async () => 'local-' + id), { signal: s }), runPod: async () => 'pod-' + id });
  const fresh = mk('n1', 'new-video'); t = 5000; const late = mk('o1', 'old-video'); const unknown = mk('u1', 'other');
  n.free = 1;
  assert.equal(r.tick(), 1);
  assert.equal(await late, 'pod-o1', 'the nearly finished video goes first although it registered later');
  t = 20000; n.free = 1; assert.equal(r.tick(), 1);
  assert.equal(await fresh, 'pod-n1', 'known priority before unknown');
  await L.grant(); assert.equal(await unknown, 'local-u1');
});
test('two actual browser places, not twelve generic GPU slots; the rest never leave their local lane',async()=>{
  const L=lane(), n=native({free:22}),g={available:2};
  const r=R.createRescue(n,{settings:on,renderWindow:()=>g.available});
  const jobs=Array.from({length:12},(_,i)=>r.race({jobId:String(i),workload:'animations',
    runLocal:(s,guard)=>L.run(i,'frameshift',guard(()=>i),{signal:s}),runPod:()=>-1}));
  assert.equal(r.tick(),2);
  assert.equal(L.waiters.length,10);
  g.available=0;assert.equal(r.tick(),0);
  while(L.waiters.length)await L.grant();
  assert.deepEqual(await Promise.all(jobs),[-1,-1,2,3,4,5,6,7,8,9,10,11]);
});
test('timer cannot erase segment context, including a pod decline back to the same local scheduler',async()=>{
  const {AsyncLocalStorage}=require('node:async_hooks');
  const als=new AsyncLocalStorage(), L=lane(), n=native({free:12}), seen=[];
  const r=R.createRescue(n,{settings:on,renderWindow:()=>1});
  const sched={run:(...args)=>{seen.push(als.getStore());return L.run(...args);}};
  const wrapped=R.wrapRendererLane((j,l,label,f,o)=>o.scheduler.run(j,l,f,o.timingMeta),r,{isRemote:()=>false});
  const p=als.run('segment-7',()=>wrapped('a','frameshift','Custom animation',()=>42,
    {scheduler:sched,workload:'animations',timingMeta:{taskClass:'animation-render'}}));
  assert.equal(als.run('timer',()=>r.tick()),1);
  await tick();assert.deepEqual(seen,['segment-7','segment-7']);
  assert.equal(L.waiters.length,1);await L.grant();assert.equal(await p,42);
});
test('all custom turns before ordinary renders, recovery first, assembly and pins protected',async()=>{
  let t=1000;const L=lane(),n=native({free:20,jobPriorities:()=>new Map([['pin','4|00|z'],['finish','2|04|x'],['ca','4|19|y'],['normal','4|01|x']])});
  const r=R.createRescue(n,{settings:on,now:()=>t,renderWindow:()=>1});
  const chosen=[];
  const mk=(jobId,custom=false,priority=0)=>r.race({jobId,custom,priority,workload:'animations',
    runLocal:(s,guard)=>L.run(jobId,'frameshift',guard(()=>jobId),{signal:s}),runPod:()=>chosen.push(jobId)});
  const promises=[mk('normal'),mk('ca',true),mk('ca',true),mk('ca',true),mk('pin'),mk('finish'),mk('recovery',false,1)];
  for(let i=0;i<7;i++){assert.equal(r.tick(),1);await tick();t+=9000;}
  await Promise.all(promises);
  assert.deepEqual(chosen,['recovery','finish','pin','ca','ca','ca','normal']);
});
test('stale or absent capacity never evicts a local waiter; non-static pools keep native capacity',async()=>{
  let free=0;const L=lane(),n=native({free:5}),r=R.createRescue(n,{settings:on,renderWindow:()=>free});
  const p=r.race({jobId:'j',workload:'animations',runLocal:(s,g)=>L.run('j','frameshift',g(()=>1),{signal:s}),runPod:()=>2});
  assert.equal(r.tick(),0);assert.equal(L.waiters.length,1);free=null;assert.equal(r.tick(),1);assert.equal(await p,2);
});
test('static capacity: only fresh available, never cumulative reserved; other pools untouched',()=>{
  const data={pods:[{provider:'Vultr',state:'ready'}],staticRender:{reserved:95,pending:1,fresh:true,available:1}};
  const host={view:()=>data};
  assert.equal(R.staticWindow(host),1);
  data.staticRender.fresh=false;assert.equal(R.staticWindow(host),0);
  data.pods.push({provider:'RunPod',state:'ready',capabilities:{render:true}});
  assert.equal(R.staticWindow(host),null);
  assert.equal(R.staticWindow(null),null);
});
test('upgrade retains the original timer and old local requests, new custom wins and can be reverted',async()=>{
  const n=native({free:20,isRemote:()=>false}), L=lane();
  const r=R.createRescue(n,{settings:on}), before=r.tick;
  const timer=()=>r.tick();
  const api={version:R.VERSION,rescue:r,timer,tick:r.tick,stats:r.stats};
  const old=r.race({jobId:'old',workload:'animations',runLocal:(s,g)=>L.run('old','frameshift',g(()=>7),{signal:s}),runPod:()=>0});
  delete r.entries[0].bound;
  let remote=false;
  const orig=(j,l,label,f,o)=>o.scheduler.run(j,remote?'gpuFfmpeg':l,f,o.timingMeta);
  const oldLane=R.wrapRendererLane(orig,r,n);
  let fn=oldLane; const od={get:()=>fn,set:v=>{fn=v;}};
  const opts={api,native:n,od,settings:on,renderWindow:()=>1};
  const policy=R.upgradeLive(opts);
  assert.throws(()=>R.upgradeLive(opts));assert.equal(api.timer,timer);
  const scheduler={run:(j,l,f,o)=>l==='gpuFfmpeg'?f():L.run(j,l,f,o)};
  const normal=fn('overlay','frameshift','Overlay layer',()=>8,{scheduler,workload:'animations'});
  const p=fn('ca','frameshift','Custom animation',()=>9,{scheduler,workload:'animations',timingMeta:{taskClass:'animation-render'}});
  remote=true;assert.equal(timer(),1);assert.equal(await p,9);
  assert.equal(api.stats().customMoved,1);assert.equal(api.stats().registered,3);
  assert.equal(api.stats().waiting,2);assert.equal(L.waiters[0].jobId,'old');
  await L.grant();await L.grant();assert.equal(await old,7);assert.equal(await normal,8);
  assert.equal(api.stats().local,2);assert.equal(policy.undo(),true);
  assert.equal(fn,oldLane);assert.equal(r.tick,before);assert.equal(api.timer,timer);
});
test('upgrade v2 during active pod work; disappearance preserves original local waiters',async()=>{
  const n=native({free:20,isRemote:()=>false}),L=lane();
  const r=R.createRescue(n,{settings:on,renderWindow:()=>1});
  const oldPolicy={version:2},base=r.stats;
  r.policy=oldPolicy;r.stats=()=>({...base(),policy:2});
  const api={version:R.VERSION,rescue:r,timer:()=>r.tick(),tick:r.tick,stats:r.stats};
  let fn=R.wrapRendererLane(()=>{},r,n),release;
  const od={get:()=>fn,set:v=>{fn=v;}};
  const local=[],pod=[];
  const mk=(jobId,custom)=>r.race({jobId,custom,workload:'animations',
    runLocal:(s,g)=>L.run(jobId,'frameshift',g(()=>local.push(jobId)),{signal:s}),
    runPod:()=>{pod.push(jobId);return new Promise(ok=>{release=ok;});}});
  const done=[mk('ordinary',false),mk('ca1',true),mk('ca2',true)];
  assert.equal(api.timer(),1);await tick();
  assert.deepEqual(pod,['ca1']);
  const opts={api,native:n,od,settings:on,renderWindow:()=>0};
  const policy=R.upgradeLive(opts);
  assert.equal(api.stats().policy,3);assert.equal(api.stats().waiting,2);
  assert.equal(api.stats().customMoved,1);assert.equal(api.stats().maxStaticBatch,1);
  assert.throws(()=>R.upgradeLive(opts));
  release(1);await tick();n.free=0;n.present=false;n.poolOn=()=>false;
  done.push(mk('ca3',true));
  for(let i=0;i<5;i++)assert.equal(api.timer(),0);
  assert.equal(api.stats().pod,1);assert.equal(api.stats().registered,4);
  for(let i=0;i<3;i++)await L.grant();
  await Promise.all(done);
  assert.deepEqual(local,['ordinary','ca2','ca3']);assert.equal(api.stats().waiting,0);
  assert.equal(api.stats().local,3);assert.equal(api.stats().errors,0);
  assert.equal(policy.undo(),true);assert.equal(r.policy,oldPolicy);
});
