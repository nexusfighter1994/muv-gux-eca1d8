import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
# Native shapes from the loaded bundle of 2026-11-30 (image 2026.11.27.14), names shortened.
NATIVE = '''const CYe=new Map;function cBn(e){let t=CYe.get(e)||{activeCalls:0,lastCycleAt:0};t.activeCalls+=1,t.lastCycleAt=Date.now(),CYe.set(e,t);let r=!1;return{heartbeat(){r||(t.lastCycleAt=Date.now())},end(){r||(r=!0,t.activeCalls-=1,t.activeCalls===0&&CYe.delete(e))}}}
const nb=(scope,fn)=>fn();var dqs;const v2o={dispatchSegment:async a=>a};
async function Zqs({ctx:e,row:t,slug:r,jobId:a,avatarPlanning:u=!1}){let{db:d,nowIso:p,emit:f,checkAbort:h}=e;h();return __native({ctx:e,row:t,jobId:a,db:d})}
async function tzs(e){let{jobId:t,checkAbort:o,db:i}=e;let b=()=>o();let l="slug";
let N=async(H,W={})=>{try{let z=await nb({chunkId:H.id,segmentId:null},()=>Zqs({ctx:{...e,checkAbort:b},row:H,slug:l,jobId:t,avatarPlanning:W.avatarPlanning===!0}));return z}catch(z){throw z}};
return N(e.row)}
({dispatchSegment:dqs}=v2o);/* vf-custom:auth-retry-v1 */try{dqs=__vfCustom.wrapDispatchAuthRetry(dqs,{isAborted:e=>false});__vfCustom.report("authRetry",true)}catch(e){__vfCustom.report("authRetry",false,String(e))};var fqs=/x/;
'''


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = {}
        source = ROOT / 'chunk-auth-retry-install.py'
        exec(compile(source.read_text(encoding='utf-8'), str(source), 'exec'), cls.module)

    def patch(self, text=NATIVE):
        return self.module['patch_node'](text)

    def test_names_and_single_idempotent_hook(self):
        self.assertEqual(self.module['names'](NATIVE), {'worker': 'Zqs', 'patient': 'cBn'})
        once = self.patch()
        self.assertEqual(once.count(self.module['MARKER']), 1)
        self.assertEqual(self.patch(once), once)
        # The hook sits right behind the auth-retry hook and before the next native statement.
        self.assertIn('String(e))};' + self.module['MARKER'] + 'try{Zqs=__vfCustom.wrapChunkAuthRetry(Zqs,{patient:e=>cBn(e)});', once)
        self.assertIn('catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))};var fqs=/x/;', once)

    def test_missing_or_ambiguous_shapes_stop_the_build(self):
        cases = {
            'no chunk worker call': NATIVE.replace('()=>Zqs({ctx:{...e,checkAbort:b},row:H,', '()=>Zqs({ctx:{...e,checkAbort:q},row:H,'),
            'worker defined differently': NATIVE.replace('async function Zqs({ctx:e,row:t,', 'async function Zqs({ctx:e,chunk:t,'),
            'worker used a third time': NATIVE + 'const other=()=>Zqs({});',
            'no patient registry': NATIVE.replace('{activeCalls:0,lastCycleAt:0}', '{calls:0}'),
            'auth-retry hook missing': NATIVE.replace('catch(e){__vfCustom.report("authRetry",false,String(e))}', 'catch(e){}'),
        }
        for label, text in cases.items():
            with self.subTest(label):
                with self.assertRaises(RuntimeError):
                    self.patch(text)
        with self.assertRaises(RuntimeError):
            self.patch(self.patch() + self.module['MARKER'])

    def test_the_patched_code_runs_the_wrapper_and_falls_back_when_it_throws(self):
        patched = self.patch()
        harness = '''
const events = [];
globalThis.__native = async a => ({ ran: true, row: a.row, hasDb: !!a.db });
function run(custom) {
  globalThis.__vfCustom = custom;
  return new Function(SOURCE + '; return {Zqs, tzs};')();
}
(async () => {
  const out = {};
  // 1. the wrapper is installed and the chunk loop calls the wrapped worker
  let seen = null;
  let api = run({ wrapDispatchAuthRetry: f => f, report: (n, ok, m) => events.push([n, ok, m || null]),
    wrapChunkAuthRetry: (original, native) => { seen = { original: typeof original, patient: typeof native.patient };
      const beat = native.patient('job-1'); beat.heartbeat(); beat.end();
      return async args => ({ wrapped: true, inner: await original(args) }); } });
  out.first = await api.tzs({ jobId: 'job-1', checkAbort() {}, db: {}, row: { id: 'c1' } });
  out.seen = seen;
  // 2. a wrapper that throws leaves the native worker in place
  api = run({ wrapDispatchAuthRetry: f => f, report: (n, ok, m) => events.push([n, ok, m || null]),
    wrapChunkAuthRetry: () => { throw new Error('boom'); } });
  out.second = await api.tzs({ jobId: 'job-2', checkAbort() {}, db: {}, row: { id: 'c2' } });
  out.events = events;
  console.log(JSON.stringify(out));
})();
'''.replace('SOURCE', json.dumps(patched))
        done = subprocess.run(['node', '-e', harness], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        out = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertEqual(out['first'], {'wrapped': True, 'inner': {'ran': True, 'row': {'id': 'c1'}, 'hasDb': True}})
        self.assertEqual(out['seen'], {'original': 'function', 'patient': 'function'})
        self.assertEqual(out['second'], {'ran': True, 'row': {'id': 'c2'}, 'hasDb': True})
        self.assertEqual(out['events'], [['authRetry', True, None], ['chunkAuthRetry', True, None], ['authRetry', True, None], ['chunkAuthRetry', False, 'Error: boom']])


if __name__ == '__main__':
    unittest.main()
