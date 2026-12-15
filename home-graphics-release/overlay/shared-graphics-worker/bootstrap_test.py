import hashlib, importlib.util, io, json, shutil, sys, tempfile, unittest
from pathlib import Path
from installer import patch_source
from graphics_bootstrap import attach_graphics

HERE = Path(__file__).resolve().parent
NATIVE = Path('E:/VidForgeHomeBoost/vf-speed-20261002/ffmpeg/pc_ffmpeg_worker.py')
sys.path.insert(0, str(NATIVE.parent))
spec = importlib.util.spec_from_file_location('graphics_test_native', NATIVE)
native = importlib.util.module_from_spec(spec); spec.loader.exec_module(native)

class Tests(unittest.TestCase):
    def test_guard_auth_order(self):
        source = NATIVE.read_text(encoding='utf-8')
        patched = patch_source(source)
        compile(patched, 'release-worker', 'exec')
        self.assertLess(patched.index('hmac.compare_digest(auth'), patched.index("if self.path.startswith(('/motion/'"))
        self.assertIn("('127.0.0.1', port)", patched)
        with self.assertRaises(ValueError): patch_source(source+'x')
        (HERE / 'worker.patched.py').write_text(patched, encoding='utf-8')

    def test_real_worker_accounting_health_pacing_and_offline(self):
        with tempfile.TemporaryDirectory(dir=HERE) as directory:
            root = Path(directory)
            for folder in ('motion-offload', 'map-offload'):
                (root / folder).mkdir()
            for name in ('adapter.py', 'transport.py'):
                shutil.copy2(HERE.parent / 'motion-offload' / name, root / 'motion-offload' / name)
            shutil.copy2(HERE.parent / 'map-offload/service.py', root / 'map-offload/service.py')
            for folder in ('motion-offload', 'map-offload'):
                (root / folder / 'runtime.json').write_text(json.dumps({'node': sys.executable, 'contract': 'test'}))
            worker = native.Worker(shutil.which('ffmpeg'), 'fixture-token', root/'state', probe_gpu=False, nvenc_enabled=False)
            try:
                worker.config.update(enabled=True, cpuWorkers=18, gpuWorkers=6)
                graphics = attach_graphics(worker, root)
                self.assertIs(graphics.motion.slot, graphics.maps.slot)
                release = graphics.motion.acquire_gpu()
                self.assertEqual(worker.busy, {'cpu':1,'gpu':1})
                self.assertEqual(worker.health()['graphicsBusy'],1)
                self.assertEqual(worker.health()['graphicsCapacity'],1)
                release(); release()
                self.assertEqual(worker.busy, {'cpu':0,'gpu':0})
                self.assertEqual(worker.health()['graphicsBusy'],0)
                worker.busy['gpu']=6
                self.assertIsNone(graphics.maps.acquire_gpu()); worker.busy['gpu']=0
                worker.config['enabled']=False
                self.assertIsNone(graphics.maps.acquire_gpu()); worker.config['enabled']=True
                self.assertEqual(worker.health()['completedMap'],0)
                self.assertEqual(worker.health()['completedMotion'],0)
                self.assertEqual(worker.completed_nvenc,0)
                class Pace:
                    def __init__(self): self.total=0
                    def take(self, size): self.total+=size
                class Handler:
                    path='/map/health'; command='GET'; headers={}; rfile=io.BytesIO(); wfile=io.BytesIO()
                    connection=type('Connection',(),{'settimeout':lambda *args:None})()
                    def respond(self,*args): pass
                    def send_response(self, code): self.code=code
                    def send_header(self,*args): pass
                    def end_headers(self): pass
                handler=Handler(); down=Pace(); up=Pace()
                graphics.dispatch(handler,down,up)
                self.assertEqual(handler.code,200);self.assertGreater(up.total,0)
                self.assertEqual(handler.path,'/map/health')
                body=json.dumps({'id':'a'*32,'contract':'test','timeoutMs':1000}).encode()
                handler.path='/map/render';handler.command='POST';handler.headers={'Content-Length':str(len(body))};handler.rfile=io.BytesIO(body)
                worker.busy['gpu']=6
                with self.assertRaisesRegex(RuntimeError,'unavailable'):graphics.dispatch(handler,down,up)
                self.assertEqual(down.total,len(body));self.assertFalse(graphics.motion.slot.locked())
                self.assertEqual(handler.path,'/map/render');worker.busy['gpu']=0
                (HERE/'test-proof.json').write_text(json.dumps({'actualWorkerClass':type(worker).__name__,
                    'cpuWorkers':18,'gpuWorkers':6,'sharedSlot':True,'pacedOutputBytes':up.total,'pacedInputBytes':down.total,
                    'health':graphics.health(),'completedNvenc':worker.completed_nvenc},indent=2))
            finally:
                if getattr(worker,'graphics',None):worker.graphics.close()
                worker.close()

if __name__=='__main__':unittest.main()
