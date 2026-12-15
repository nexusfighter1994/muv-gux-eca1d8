"""vf-custom:ocr-gpu-v3 - shared detection process: same bytes through, CPU fallback on every failure, recovery, exact preprocessing."""
import json
import os
from pathlib import Path
import secrets
import sys
import threading
import time
import unittest
from multiprocessing.connection import Client, Listener

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import det_host
import warm_pool


def model(tensor):  # deterministic stand-in for the network
    return (tensor[:, :1] * 2 + tensor[:, 1:2] - tensor[:, 2:3] * .5).astype(np.float32)


class Server:
    def __init__(self, run=model, handler=None):
        self.address, self.key = r'\\.\pipe\vf-ocr-test-' + secrets.token_hex(6), secrets.token_hex(32)
        self.host = det_host.Host(run)
        self.handler = handler or self.host.serve
        self.stopped = False
        self.start()

    def start(self):
        self.listener = Listener(self.address, family='AF_PIPE', backlog=32, authkey=bytes.fromhex(self.key))
        self.connections = []
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        listener = self.listener
        while not self.stopped:
            try: connection = listener.accept()
            except Exception:
                if self.stopped: return
                continue
            if self.stopped: connection.close(); return
            self.connections.append(connection)
            threading.Thread(target=self.handler, args=(connection,), daemon=True).start()

    def stop(self):
        self.stopped = True
        for connection in self.connections:
            try: connection.close()
            except OSError: pass
        try: Client(self.address, family='AF_PIPE', authkey=bytes.fromhex(self.key)).close()
        except Exception: pass
        self.listener.close()


@unittest.skipUnless(os.name == 'nt', 'Windows named pipes')
class DetHostTests(unittest.TestCase):
    def setUp(self):
        self.reply, self.retry = det_host.REPLY_SEC, det_host.RETRY_SEC
        det_host.RETRY_SEC = .3
        self.local_calls = 0

    def tearDown(self):
        det_host.REPLY_SEC, det_host.RETRY_SEC = self.reply, self.retry

    def local(self, tensor):
        self.local_calls += 1
        return [model(tensor)]

    def pair(self, server):
        link = det_host.Link(server.address, server.key)
        return link, det_host.RemoteDetector(self.local, link)

    def tensor(self, h=64, w=96, seed=1):
        return np.random.default_rng(seed).random((1, 3, h, w), np.float32)

    def test_same_result_for_changing_sizes_and_the_block_grows(self):
        server = Server(); self.addCleanup(server.stop)
        link, detector = self.pair(server)
        for i, (h, w) in enumerate([(64, 96), (1600, 896), (32, 32), (1984, 1984), (288, 480)]):
            t = self.tensor(h, w, i)
            out = detector(t)
            self.assertTrue(np.array_equal(out[0], model(t)))
            self.assertEqual(out[0].dtype, np.float32)
        self.assertEqual((link.remote, link.local, self.local_calls), (5, 0, 0))
        detector._drop()

    def test_many_detectors_at_once_never_mix_pictures_and_the_gpu_runs_one_at_a_time(self):
        running, peak, guard = [0], [0], threading.Lock()
        def slow(tensor):
            with guard: running[0] += 1; peak[0] = max(peak[0], running[0])
            time.sleep(.002); out = model(tensor)
            with guard: running[0] -= 1
            return out
        server = Server(slow); self.addCleanup(server.stop)
        link = det_host.Link(server.address, server.key); bad = []
        def work(k):
            detector = det_host.RemoteDetector(self.local, link)
            for i in range(25):
                t = self.tensor(32 * (1 + (k + i) % 7), 32 * (1 + (k * i) % 5), k * 1000 + i)
                if not np.array_equal(detector(t)[0], model(t)): bad.append((k, i))
            detector._drop()
        threads = [threading.Thread(target=work, args=(k,)) for k in range(16)]
        [t.start() for t in threads]; [t.join() for t in threads]
        self.assertEqual((bad, peak[0], link.remote, link.local), ([], 1, 400, 0))

    def test_host_error_falls_back_to_cpu_and_comes_back(self):
        fail = [True]
        def run(tensor):
            if fail[0]: raise RuntimeError('device removed')
            return model(tensor)
        server = Server(run); self.addCleanup(server.stop)
        link, detector = self.pair(server); t = self.tensor()
        self.assertTrue(np.array_equal(detector(t)[0], model(t)))
        self.assertEqual((link.remote, link.local), (0, 1))
        fail[0] = False
        detector(t); self.assertEqual((link.remote, link.local), (0, 2))     # still backing off
        time.sleep(.35)
        self.assertTrue(np.array_equal(detector(t)[0], model(t)))
        self.assertEqual((link.remote, link.local), (1, 2))
        detector._drop()

    def test_late_answer_is_never_taken_for_the_next_picture(self):
        det_host.REPLY_SEC = .2
        delay = [.6]
        def run(tensor):
            out = model(tensor); time.sleep(delay[0]); return out
        server = Server(run); self.addCleanup(server.stop)
        link, detector = self.pair(server); first, second = self.tensor(seed=1), self.tensor(seed=2)
        self.assertTrue(np.array_equal(detector(first)[0], model(first)))
        delay[0] = 0; time.sleep(.8)
        self.assertTrue(np.array_equal(detector(second)[0], model(second)))
        self.assertEqual((link.remote, link.local), (1, 1))
        detector._drop()

    def test_missing_host_and_wrong_key_use_the_cpu(self):
        t = self.tensor()
        gone = det_host.Link(r'\\.\pipe\vf-ocr-test-none-' + secrets.token_hex(4), secrets.token_hex(32))
        started = time.monotonic()
        self.assertTrue(np.array_equal(det_host.RemoteDetector(self.local, gone)(t)[0], model(t)))
        self.assertLess(time.monotonic() - started, 5)
        server = Server(); self.addCleanup(server.stop)
        wrong = det_host.Link(server.address, secrets.token_hex(32))
        self.assertTrue(np.array_equal(det_host.RemoteDetector(self.local, wrong)(t)[0], model(t)))
        link, detector = self.pair(server)
        detector(t); self.assertEqual((wrong.remote, link.remote), (0, 1)); detector._drop()

    def test_host_refuses_odd_messages_and_keeps_serving(self):
        server = Server(); self.addCleanup(server.stop)
        connection = Client(server.address, family='AF_PIPE', authkey=bytes.fromhex(server.key)); self.addCleanup(connection.close)
        for message in ({'op': 'det'}, {'op': 'det', 'shape': [1, 3, 64, 9000], 'block': 'x'}, {'op': 'det', 'shape': [1, 3, 64, 65], 'block': 'x'},
                        {'op': 'det', 'shape': [1, 3, 64, 64], 'block': 'not-there'}, {'op': 'det', 'shape': [1, 3, 64, 64], 'block': 5}):
            connection.send_bytes(json.dumps(message).encode())
            self.assertTrue(connection.poll(5)); self.assertIs(json.loads(connection.recv_bytes())['ok'], False)
        connection.send_bytes(b'{"op":"ping"}')
        status = json.loads(connection.recv_bytes())
        self.assertEqual((status['ok'], status['contract'], status['failed'], status['busySec']), (True, det_host.CONTRACT, 5, 0))

    def test_unknown_tensor_kinds_stay_on_the_cpu(self):
        server = Server(); self.addCleanup(server.stop)
        link, detector = self.pair(server)
        self.assertEqual(detector(np.zeros((1, 3, 64, 64), np.float64))[0].shape, (1, 1, 64, 64))
        self.assertEqual((link.remote, link.local), (0, 1))

    def test_preprocessing_is_bit_identical(self):
        import cv2
        from rapidocr_onnxruntime.ch_ppocr_det import utils
        original = utils.DetPreProcess.__call__
        self.addCleanup(setattr, utils.DetPreProcess, '__call__', original)
        rng = np.random.default_rng(3); images = [rng.integers(0, 256, (h, w, 3), np.uint8) for h, w in ((270, 480), (901, 1600), (1600, 1067), (33, 700))]
        images.append(np.repeat(np.arange(256, dtype=np.uint8)[None, :, None], 64, 0).repeat(3, 2))
        configs = [(960, 'max', [.5] * 3, [.5] * 3), (2000, 'max', [.485, .456, .406], [.229, .224, .225])]
        want = [utils.DetPreProcess(*c)(i) for c in configs for i in images]
        det_host.fast_preprocess(); det_host.fast_preprocess()
        self.assertIsNot(utils.DetPreProcess.__call__, original)
        got = [utils.DetPreProcess(*c)(i) for c in configs for i in images]
        for a, b in zip(want, got):
            self.assertEqual((a.dtype, a.shape), (b.dtype, b.shape)); self.assertEqual(a.tobytes(), np.ascontiguousarray(b).tobytes())

    def test_pool_restarts_a_host_that_died(self):
        script = Path(self.id().replace('.', '_') + '.py').resolve()
        script.write_text("import json,sys,time;print(json.dumps({'ready':True,'contract':'%s'}),flush=True);time.sleep(60)" % det_host.CONTRACT)
        self.addCleanup(script.unlink)
        before = {k: os.environ.get(k) for k in (det_host.ENV_PIPE, det_host.ENV_KEY)}
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in before.items()])
        host = warm_pool.DetHost(script=script, check_sec=0); self.addCleanup(host.close)
        self.assertFalse(host.alive()); host.maintain(); self.assertTrue(host.alive()); first = host.worker.proc.pid
        host.worker.proc.kill(); host.worker.proc.wait(5)
        self.assertFalse(host.alive()); host.maintain(); self.assertTrue(host.alive())
        self.assertNotEqual(first, host.worker.proc.pid); self.assertEqual(host.starts, 2)
        host.link.ping = lambda: (_ for _ in ()).throw(TimeoutError())       # alive but silent: ended after three misses
        for _ in range(3): host.maintain()
        self.assertFalse(host.alive()); host.maintain(); self.assertEqual(host.starts, 3)


if __name__ == '__main__':
    unittest.main()
