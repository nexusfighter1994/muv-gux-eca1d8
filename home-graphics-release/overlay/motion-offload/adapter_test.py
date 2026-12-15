import unittest, threading, types, pathlib
from adapter import make_adapter, patch_worker, paced_dispatch
class Test(unittest.TestCase):
    def test_input_pacing_and_custom_cap(self):
        import io,json,base64
        counts=[];body=json.dumps({'assets':[{'data':base64.b64encode(b'x'*1024).decode()}]}).encode()
        h=types.SimpleNamespace(headers={'Content-Length':str(len(body))},rfile=io.BytesIO(body),connection=types.SimpleNamespace(settimeout=lambda x:None))
        w=types.SimpleNamespace(transfer_limits=types.SimpleNamespace(get=lambda:dict(ffmpegMaxFileMb=.0001,ffmpegMaxTotalMb=1)))
        rate=types.SimpleNamespace(take=counts.append)
        with self.assertRaisesRegex(ValueError,'custom input cap'):paced_dispatch(h,w,rate,rate)
        self.assertEqual(sum(counts),len(body))
    def test_custom_output_cap_before_headers(self):
        import io, base64
        from unittest.mock import patch
        sent=[]
        h=types.SimpleNamespace(headers={},path='/motion/render',command='POST',rfile=io.BytesIO(),wfile=io.BytesIO(),connection=types.SimpleNamespace(settimeout=lambda x:None),respond=lambda *x:None,send_response=lambda *x:sent.append(x),send_header=lambda *x:None,end_headers=lambda:None)
        w=types.SimpleNamespace(motion=None,transfer_limits=types.SimpleNamespace(get=lambda:dict(ffmpegMaxFileMb=1,ffmpegMaxTotalMb=1)))
        def dispatch(handler,*args):
            handler.respond(200,{'data':base64.b64encode(b'x'*(1024**2+1)).decode()})
            return True
        rate=types.SimpleNamespace(take=lambda x:None)
        with patch('transport.dispatch_motion',dispatch):
            with self.assertRaisesRegex(ValueError,'custom output cap'):paced_dispatch(h,w,rate,rate)
        self.assertEqual(sent,[])
    def test_uncertain_kill_quarantines(self):
        from unittest.mock import patch
        from transport import MotionService
        s=MotionService([], 'x', lambda:None)
        s.jobs['0'*32]=types.SimpleNamespace(pid=123,poll=lambda:None)
        with patch('transport.os.name','nt'),patch('transport.subprocess.run',return_value=types.SimpleNamespace(returncode=1)):
            with self.assertRaises(RuntimeError):s.cancel('0'*32)
        self.assertTrue(s.quarantined)
        with self.assertRaisesRegex(RuntimeError,'termination unconfirmed'):s.cancel('1'*32)
    def test_real_worker_budget_and_patch(self):
        w=types.SimpleNamespace(lock=threading.RLock(),stopping=threading.Event(),ready=True,config={'enabled':True,'cpuWorkers':18,'gpuWorkers':6},busy={'cpu':17,'gpu':5})
        s=make_adapter(w,[], 'test'); release=s.acquire_gpu();self.assertEqual(w.busy,{'cpu':18,'gpu':6});self.assertIsNone(s.acquire_gpu());release();release();self.assertEqual(w.busy,{'cpu':17,'gpu':5})
        p=pathlib.Path('E:/VidForgeHomeBoost/vf-speed-20261002/ffmpeg/pc_ffmpeg_worker.py');text=p.read_text();patched=patch_worker(text)
        compile(patched,'worker-clone','exec');self.assertLess(patched.index("hmac.compare_digest"),patched.index('from adapter import paced_dispatch'))
        pathlib.Path(__file__).with_name('pc_ffmpeg_worker.clone.py').write_text(patched)
        with self.assertRaises(ValueError):patch_worker('changed')
    def test_factory_with_actual_worker_instance(self):
        import tempfile, shutil, importlib.util
        clone=pathlib.Path(__file__).with_name('pc_ffmpeg_worker.clone.py')
        source=pathlib.Path('E:/VidForgeHomeBoost/vf-speed-20261002/ffmpeg/pc_ffmpeg_worker.py')
        clone.write_text(patch_worker(source.read_text()))
        spec=importlib.util.spec_from_file_location('motion_worker_clone',clone);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory(dir=clone.parent) as root:
            worker=module.Worker(shutil.which('ffmpeg'), 'local-test-only',root,probe_gpu=False)
            try:
                worker.update_config(dict(enabled=True,cpuWorkers=18,gpuWorkers=6))
                service=make_adapter(worker,[],'test');release=service.acquire_gpu()
                self.assertEqual(worker.busy,dict(cpu=1,gpu=1));self.assertEqual(worker.health()['gpuBusy'],1)
                release();self.assertEqual(worker.busy,dict(cpu=0,gpu=0))
            finally:worker.close()
    def test_pacing(self):
        import io
        counts=[[],[]]
        class H:
            headers={'Content-Length':'0'};path='/motion/health';command='GET';rfile=io.BytesIO();wfile=io.BytesIO();connection=types.SimpleNamespace(settimeout=lambda x:None)
            respond=lambda *x:None
            send_response=lambda *x:None
            send_header=lambda *x:None
            end_headers=lambda *x:None
        w=types.SimpleNamespace(motion=types.SimpleNamespace(contract='test'),transfer_limits=types.SimpleNamespace(get=lambda:dict(ffmpegMaxFileMb=64,ffmpegMaxTotalMb=96)))
        paced_dispatch(H(),w,types.SimpleNamespace(take=counts[0].append),types.SimpleNamespace(take=counts[1].append));self.assertGreater(sum(counts[1]),0)
if __name__=='__main__':unittest.main()
