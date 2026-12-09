import json
from pathlib import Path
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
# Native shapes from the loaded bundle of 2026-11-30 (image 2026.11.27.14); the detector is copied character for
# character, the stream reader is shortened to the part that creates and uses it.
NATIVE = r'''function OJs(){let e="",t="field";return r=>{let n=!1;for(let o of String(r||"")){if(o===`
`||o==="\r"){e="",t="field";continue}if(t==="data"){/\s/u.test(o)||(n=!0);continue}t!=="other"&&(e+=o,"data:".startsWith(e)?e==="data:"&&(t="data"):t="other")}return n}}function $O(chunks){let T=OJs(),k=0;return chunks.map(c=>T(c))}
var $Re=a=>a;/* vf-custom:pause-map-release-v1 */try{$Re=__vfCustom.wrapPauseMapRelease($Re,{release:(e,t)=>0});__vfCustom.report("pauseMapRelease",true)}catch(e){__vfCustom.report("pauseMapRelease",false,String(e))};var fqs=/x/;
'''


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = {}
        source = ROOT / 'sse-data-detector-install.py'
        exec(compile(source.read_text(encoding='utf-8'), str(source), 'exec'), cls.module)

    def patch(self, text=NATIVE):
        return self.module['patch_node'](text)

    def test_names_and_single_idempotent_hook(self):
        self.assertEqual(self.module['names'](NATIVE), {'factory': 'OJs'})
        once = self.patch()
        self.assertEqual(once.count(self.module['MARKER']), 1)
        self.assertEqual(self.patch(once), once)
        self.assertIn('catch(e){__vfCustom.report("pauseMapRelease",false,String(e))};' + self.module['MARKER']
                      + 'try{OJs=__vfCustom.wrapSseDataDetector(OJs);__vfCustom.report("sseDataDetector",true)}', once)
        self.assertIn('catch(e){__vfCustom.report("sseDataDetector",false,String(e))};var fqs=/x/;', once)

    def test_any_change_of_the_app_function_stops_the_build(self):
        cases = {
            'another whitespace test': NATIVE.replace('/\\s/u.test(o)', '/\\s/.test(o)'),
            'another field name': NATIVE.replace('"data:".startsWith(e)', '"event:".startsWith(e)'),
            'no carriage return': NATIVE.replace('||o==="\\r"', ''),
            'iterates differently': NATIVE.replace('for(let o of String(r||""))', 'for(let o of r)'),
            'factory used twice': NATIVE + 'const again=OJs();',
            'reader creates it differently': NATIVE.replace('let T=OJs(),k=0;', 'let T=OJs();let k=0;'),
            'pause-map-release hook missing': NATIVE.replace('catch(e){__vfCustom.report("pauseMapRelease",false,String(e))}', 'catch(e){}'),
        }
        for label, text in cases.items():
            with self.subTest(label):
                self.assertNotEqual(text, NATIVE, 'the case must really change the text')
                with self.assertRaises(RuntimeError):
                    self.patch(text)
        with self.assertRaises(RuntimeError):
            self.patch(self.patch() + self.module['MARKER'])

    @unittest.skipUnless(shutil.which('node'), 'node is needed to run the patched code')
    def test_the_patched_code_uses_the_wrapper_and_keeps_the_native_function_when_it_fails(self):
        harness = '''
const events = [];
function run(custom) { globalThis.__vfCustom = custom; return new Function(SOURCE + '; return {read: $O, factory: OJs};')(); }
const base = { wrapPauseMapRelease: f => f, report: (n, ok, m) => events.push([n, ok, m || null]) };
const out = {};
let made = 0;
let api = run({ ...base, wrapSseDataDetector: original => { const w = () => { made += 1; return chunk => 'fast:' + chunk; }; w.wrapped = true; w.native = original; return w; } });
out.bound = api.factory.wrapped === true;
out.first = api.read(['data: x', ': ping']);
out.made = made;
out.nativeStillWorks = api.factory.native()('data: x');
api = run({ ...base, wrapSseDataDetector: () => { throw new Error('module missing'); } });
out.native = api.read(['data: x\\n', ': ping\\n', 'da', 'ta: y']);
out.events = events.filter(e => e[0] === 'sseDataDetector');
console.log(JSON.stringify(out));
'''
        script = 'const SOURCE = ' + json.dumps(self.patch()) + ';' + harness
        done = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr[-800:])
        out = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertTrue(out['bound'])
        self.assertEqual(out['first'], ['fast:data: x', 'fast:: ping'])
        self.assertEqual(out['made'], 1)
        self.assertTrue(out['nativeStillWorks'])
        self.assertEqual(out['native'], [True, False, False, True])
        self.assertEqual(out['events'], [['sseDataDetector', True, None], ['sseDataDetector', False, 'Error: module missing']])


if __name__ == '__main__':
    unittest.main()
