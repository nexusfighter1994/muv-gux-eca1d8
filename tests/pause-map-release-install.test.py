import json
from pathlib import Path
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
# Native shapes from the loaded bundle of 2026-11-30 (image 2026.11.27.14), bodies shortened.
NATIVE = '''const ea=e=>globalThis.__job;const yU=[];const BZ=(e,t)=>{globalThis.__swept=(globalThis.__swept||0)+1};
function Phs(e,t){let r=0;for(let n of[...yU])n.jobId===e&&n.cancel(t,{source:"job_abort"})&&(r+=1);return r}
function $Re(e){let t=ea(e);if(!t)return{ok:!1,status:404,error:"Queue job not found"};if(!["queued","running"].includes(t.status))return{ok:!1,status:409,error:"Only queued or running jobs can be paused"};if(t.status==="queued")return{ok:!0,status:"paused"};let o=!0,i=o?"pausing":"paused";if(o){let s=new Error("Job paused");s.name="PipelinePausedError",s.noRetry=!0,BZ(e,s)}return{ok:!0,status:i}}
function route(e){return $Re(e)}
var c5n=a=>a,u5n=a=>a;/* vf-custom:cost-summary-throttle-v1 */try{c5n=__vfCustom.wrapCostSummary(c5n);u5n=__vfCustom.wrapCostFinishing(u5n);__vfCustom.report("costSummaryThrottle",true)}catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))};var fqs=/x/;
'''


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = {}
        source = ROOT / 'pause-map-release-install.py'
        exec(compile(source.read_text(encoding='utf-8'), str(source), 'exec'), cls.module)

    def patch(self, text=NATIVE):
        return self.module['patch_node'](text)

    def test_names_and_single_idempotent_hook(self):
        self.assertEqual(self.module['names'](NATIVE), {'pause': '$Re', 'release': 'Phs'})
        once = self.patch()
        self.assertEqual(once.count(self.module['MARKER']), 1)
        self.assertEqual(self.patch(once), once)
        self.assertIn('catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))};' + self.module['MARKER']
                      + 'try{$Re=__vfCustom.wrapPauseMapRelease($Re,{release:(e,t)=>Phs(e,t)});', once)
        self.assertIn('catch(e){__vfCustom.report("pauseMapRelease",false,String(e))};var fqs=/x/;', once)

    def test_missing_or_ambiguous_shapes_stop_the_build(self):
        cases = {
            'pause action answers differently': NATIVE.replace('error:"Only queued or running jobs can be paused"', 'error:"Cannot pause"'),
            'pause action is async': NATIVE.replace('function $Re(e)', 'async function $Re(e)'),
            'pause action never sets pausing': NATIVE.replace('i=o?"pausing":"paused"', 'i="paused"'),
            'two pause actions': NATIVE + NATIVE.split('\n')[2].replace('$Re', 'other'),
            'no waiting map cancel function': NATIVE.replace('n.cancel(t,{source:"job_abort"})', 'n.cancel(t)'),
            'cost-summary hook missing': NATIVE.replace('catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))}', 'catch(e){}'),
        }
        for label, text in cases.items():
            with self.subTest(label):
                with self.assertRaises(RuntimeError):
                    self.patch(text)
        with self.assertRaises(RuntimeError):
            self.patch(self.patch() + self.module['MARKER'])

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run the patched code')
    def test_the_patched_code_hands_back_waiting_maps_and_keeps_the_native_pause_when_the_wrapper_fails(self):
        harness = '''
const events = [];
function run(custom) {
  globalThis.__vfCustom = custom; globalThis.__swept = 0; globalThis.__job = { status: 'running' };
  return new Function(SOURCE + '; return {route, yU, pause: $Re};')();
}
const out = {};
const base = { wrapCostSummary: f => f, wrapCostFinishing: f => f, report: (n, ok, m) => events.push([n, ok, m || null]) };
// 1. the route goes through the wrapper, and the wrapper gets the app function that cancels waiting maps
let api = run({ ...base, wrapPauseMapRelease: (original, native) => { const w = id => { const r = original(id); r.released = native.release(id, new Error('Job paused')); return r; }; w.wrapped = true; return w; } });
const cancelled = [];
api.yU.push({ jobId: 'job-1', cancel: (e, o) => { cancelled.push(['job-1', e.message, o.source]); return true; } },
            { jobId: 'job-2', cancel: () => { cancelled.push(['job-2']); return true; } },
            { jobId: 'job-1', cancel: () => false });
out.bound = api.pause.wrapped === true;
out.first = api.route('job-1');
out.cancelled = cancelled;
out.swept = globalThis.__swept;
// 2. a wrapper that throws leaves the native pause action in place
api = run({ ...base, wrapPauseMapRelease: () => { throw new Error('module missing'); } });
out.native = api.route('job-1');
out.events = events.filter(e => e[0] === 'pauseMapRelease');
console.log(JSON.stringify(out));
'''
        script = 'const SOURCE = ' + json.dumps(self.patch()) + ';' + harness
        done = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr[-800:])
        out = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertTrue(out['bound'])
        self.assertEqual(out['first'], {'ok': True, 'status': 'pausing', 'released': 1})
        self.assertEqual(out['cancelled'], [['job-1', 'Job paused', 'job_abort']])
        self.assertEqual(out['swept'], 1)
        self.assertEqual(out['native'], {'ok': True, 'status': 'pausing'})
        self.assertEqual(out['events'], [['pauseMapRelease', True, None], ['pauseMapRelease', False, 'Error: module missing']])


if __name__ == '__main__':
    unittest.main()
