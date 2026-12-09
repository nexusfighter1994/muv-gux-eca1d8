import json
from pathlib import Path
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
# Native shapes from the loaded bundle of 2026-11-30 (image 2026.11.27.14), bodies shortened.
NATIVE = '''const L={prepare:s=>({run:()=>({lastInsertRowid:7}),get:()=>globalThis.__row,all:()=>[{cost:1}]})};const ge=()=>"now";
function s5n(e){globalThis.__built=(globalThis.__built||0)+1;return{complete:!0,total:1,job:e}}
function c5n(e){let t=s5n(e);return L.prepare(`UPDATE pipeline_jobs        SET cost_actual_json = @cost_actual_json, updated_at = @updated_at      WHERE job_id = @job_id`).run({job_id:e,cost_actual_json:JSON.stringify(t),updated_at:ge()}),t}
function PE({jobId:e=null}){let E=L.prepare(`INSERT INTO usage_records`).run({});return e&&c5n(e),{id:Number(E.lastInsertRowid),cost:1}}
function PSt(e,t=ge()){let r=L.prepare("SELECT * FROM queue_jobs WHERE id = ?").get(e),n=L.prepare("SELECT * FROM pipeline_jobs WHERE job_id = ?").get(e);if(!r||!n||r.status!=="completed"||n.stage!=="completed")return null;return{other:!0}}
function u5n(e,t=ge()){let r=L.prepare("SELECT * FROM queue_jobs WHERE id = ?").get(e),n=L.prepare("SELECT * FROM pipeline_jobs WHERE job_id = ?").get(e);if(!r||!n||r.status!=="completed"||n.stage!=="completed")return null;let o=L.prepare("SELECT * FROM usage_records WHERE job_id = ? ORDER BY id").all(e);if(!o.some(A=>A.cost!=null))return null;let i=c5n(e);if(!i.complete)return null;return{profile:i.total,at:t}}
function done(e,t){let out=null;try{PSt(e,t)}catch{}try{out=u5n(e,t)}catch{}return out}
var dqs=a=>a,Zqs=a=>a;/* vf-custom:auth-retry-v1 */try{dqs=__vfCustom.wrapDispatchAuthRetry(dqs,{});__vfCustom.report("authRetry",true)}catch(e){__vfCustom.report("authRetry",false,String(e))};/* vf-custom:chunk-auth-retry-v1 */try{Zqs=__vfCustom.wrapChunkAuthRetry(Zqs,{});__vfCustom.report("chunkAuthRetry",true)}catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))};var fqs=/x/;
'''


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = {}
        source = ROOT / 'cost-summary-throttle-install.py'
        exec(compile(source.read_text(encoding='utf-8'), str(source), 'exec'), cls.module)

    def patch(self, text=NATIVE):
        return self.module['patch_node'](text)

    def test_names_and_single_idempotent_hook(self):
        self.assertEqual(self.module['names'](NATIVE), {'summary': 'c5n', 'finishing': 'u5n'})
        once = self.patch()
        self.assertEqual(once.count(self.module['MARKER']), 1)
        self.assertEqual(self.patch(once), once)
        # The hook sits right behind the chunk-auth-retry hook and before the next native statement.
        self.assertIn('catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))};' + self.module['MARKER']
                      + 'try{c5n=__vfCustom.wrapCostSummary(c5n);u5n=__vfCustom.wrapCostFinishing(u5n);', once)
        self.assertIn('catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))};var fqs=/x/;', once)

    def test_missing_or_ambiguous_shapes_stop_the_build(self):
        cases = {
            'summary function stores something else': NATIVE.replace('SET cost_actual_json = @cost_actual_json,', 'SET cost_json = @cost_actual_json,'),
            'summary function used a third time': NATIVE + 'const other=()=>c5n("x");',
            'no call after a usage row': NATIVE.replace('return e&&c5n(e),{id:Number(', 'return e&&c5n(e),{row:Number('),
            'finishing step does not use the summary': NATIVE.replace('let i=c5n(e);if(!i.complete)return null;', 'let i=s5n(e);if(!i.complete)return null;') + 'c5n("x");',
            'finishing step is async': NATIVE.replace('function u5n(e,t=ge())', 'async function u5n(e,t=ge())'),
            'the call sits in a function that starts differently': NATIVE.replace('function u5n(e,t=ge()){let r=', 'function u5n(e,t=ge()){let q=1,r='),
            'finishing step waits before the call': NATIVE.replace('let i=c5n(e);', 'await 0;let i=c5n(e);'),
            'finishing step used elsewhere too': NATIVE + 'u5n("x");',
            'chunk-auth-retry hook missing': NATIVE.replace('catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))}', 'catch(e){}'),
        }
        for label, text in cases.items():
            with self.subTest(label):
                with self.assertRaises(RuntimeError):
                    self.patch(text)
        with self.assertRaises(RuntimeError):
            self.patch(self.patch() + self.module['MARKER'])

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run the patched code')
    def test_the_patched_code_uses_the_wrappers_and_keeps_the_native_functions_when_they_fail(self):
        harness = '''
const events = [];
function run(custom) {
  globalThis.__vfCustom = custom; globalThis.__built = 0; globalThis.__row = { status: 'completed', stage: 'completed' };
  return new Function(SOURCE + '; return {PE, done, c5n, u5n};')();
}
const out = {};
// 1. both functions are rebound; a usage row goes through the wrapped summary, the finishing step through its wrapper
let fresh = 0; const seen = [];
let api = run({ wrapDispatchAuthRetry: f => f, wrapChunkAuthRetry: f => f, report: (n, ok, m) => events.push([n, ok, m || null]),
  wrapCostSummary: original => { const w = id => { seen.push([id, fresh]); return fresh ? original(id) : { complete: true, total: 'window' }; }; w.wrapped = true; return w; },
  wrapCostFinishing: original => { const w = (...a) => { fresh += 1; try { return original(...a); } finally { fresh -= 1; } }; w.wrapped = true; return w; } });
out.bound = [api.c5n.wrapped === true, api.u5n.wrapped === true];
out.usage = api.PE({ jobId: 'job-1' });
out.builtAfterUsage = globalThis.__built;
out.finish = api.done('job-1', 't1');
out.builtAfterFinish = globalThis.__built;
out.seen = seen;
// 2. a wrapper that throws leaves the native functions in place
api = run({ wrapDispatchAuthRetry: f => f, wrapChunkAuthRetry: f => f, report: (n, ok, m) => events.push([n, ok, m || null]),
  wrapCostSummary: () => { throw new Error('module missing'); }, wrapCostFinishing: f => f });
api.PE({ jobId: 'job-2' });
out.nativeBuilt = globalThis.__built;
out.nativeFinish = api.done('job-2', 't2');
out.events = events.filter(e => e[0] === 'costSummaryThrottle');
console.log(JSON.stringify(out));
'''
        script = 'const SOURCE = ' + json.dumps(self.patch()) + ';' + harness
        done = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr[-800:])
        out = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertEqual(out['bound'], [True, True])
        self.assertEqual(out['usage'], {'id': 7, 'cost': 1})
        self.assertEqual(out['builtAfterUsage'], 0, 'the usage row was answered by the wrapper, not by a rebuild')
        self.assertEqual(out['finish'], {'profile': 1, 'at': 't1'})
        self.assertEqual(out['builtAfterFinish'], 1, 'the finishing step got a fresh summary')
        self.assertEqual(out['seen'], [['job-1', 0], ['job-1', 1]])
        self.assertEqual(out['nativeBuilt'], 1)
        self.assertEqual(out['nativeFinish'], {'profile': 1, 'at': 't2'})
        self.assertEqual(out['events'], [['costSummaryThrottle', True, None], ['costSummaryThrottle', False, 'Error: module missing']])


if __name__ == '__main__':
    unittest.main()
