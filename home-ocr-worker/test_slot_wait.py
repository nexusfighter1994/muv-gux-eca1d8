"""ocr-slot-wait-v1: requests above the slot count wait instead of breaking the sender's pipe. VF_OCR_SERVICE = file under test."""
import collections, http.client, importlib.util, json, os, threading, time, unittest
from pathlib import Path

PATH = Path(os.environ.get('VF_OCR_SERVICE', Path(__file__).with_name('service.py')))
spec = importlib.util.spec_from_file_location('home_ocr_service_wait', PATH); service = importlib.util.module_from_spec(spec); spec.loader.exec_module(service)
TOKEN = 'x' * 32
service.verify_models = lambda: {}
service.pool_gpu = lambda token: None
peak = {'now': 0, 'max': 0}; lock = threading.Lock()


def fake_pool(seconds):
    def run(payload, token, remaining, disconnected):
        with lock: peak['now'] += 1; peak['max'] = max(peak['max'], peak['now'])
        end = time.monotonic() + seconds
        try:
            while time.monotonic() < end:
                if disconnected(): raise ConnectionAbortedError('gone')
                time.sleep(.05)
        finally:
            with lock: peak['now'] -= 1
        ids = [i['id'] for i in json.loads(payload)['images']]
        return {'model': 'rapidocr', 'results': [{'id': i} for i in ids]}
    return run


class SlotWait(unittest.TestCase):
    def serve(self, seconds):
        service.try_warm_pool_direct = fake_pool(seconds); peak.update(now=0, max=0)
        server = service.ThreadingHTTPServer(('127.0.0.1', 0), service.Handler); server.daemon_threads = True; server.state = service.State(TOKEN)
        threading.Thread(target=server.serve_forever, daemon=True).start(); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        return server

    def fire(self, server, count, megabytes=6, mark=''):
        body = json.dumps({'images': [{'id': 'a', 'data_base64': 'QUFB' * (megabytes * 1024 * 256)}], 'recognize': True, 'max_side': 1600}).encode()
        out = collections.Counter()
        def one():
            c = http.client.HTTPConnection('127.0.0.1', server.server_address[1], timeout=60)
            try:
                c.request('POST', '/ocr', body=body, headers={'Authorization': 'Bearer ' + TOKEN, 'X-VF-Deadline-Ms': '60000'}); r = c.getresponse(); r.read(); key = r.status
            except OSError as e: key = type(e).__name__
            finally: c.close()
            with lock: out[key] += 1
        threads = [threading.Thread(target=one) for _ in range(count)]; [t.start() for t in threads]; [t.join() for t in threads]
        return dict(out)

    def idle(self, server):
        end = time.monotonic() + 5
        while time.monotonic() < end and server.state.active: time.sleep(.05)
        self.assertEqual(server.state.active, 0)
        for _ in range(service.OCR_SLOTS): self.assertTrue(server.state.slots.acquire(blocking=False))

    def test_more_requests_than_slots_all_succeed(self):
        server = self.serve(.6); got = self.fire(server, 13); print('13 gleichzeitig:', got)
        self.assertEqual(got, {200: 13}); self.assertLessEqual(peak['max'], service.OCR_SLOTS); self.assertGreaterEqual(server.state.waited, 1); self.idle(server)

    def test_a_refusal_is_a_readable_429(self):
        old, service.OCR_SLOT_WAIT_S = getattr(service, 'OCR_SLOT_WAIT_S', 0), 0; self.addCleanup(setattr, service, 'OCR_SLOT_WAIT_S', old)
        server = self.serve(1.5); got = self.fire(server, 9); print('ohne Warten:', got); self.assertEqual(got, {200: 6, 429: 3}); self.idle(server)

    def test_too_many_bodies_get_a_readable_429(self):
        server = self.serve(2.5); got = self.fire(server, 20, 2); print('20 gleichzeitig:', got)
        self.assertEqual(set(got), {200, 429}); self.assertGreaterEqual(got[200], 16); self.idle(server)

    def test_a_waiting_caller_that_leaves_takes_no_slot(self):
        server = self.serve(1.5); t = threading.Thread(target=self.fire, args=(server, 6, 1)); t.start(); time.sleep(.5)
        import socket
        body = json.dumps({'images': [{'id': 'b', 'data_base64': 'QUFB'}], 'recognize': True, 'max_side': 480}).encode()
        s = socket.create_connection(server.server_address); s.sendall(b'POST /ocr HTTP/1.1\r\nAuthorization: Bearer ' + TOKEN.encode() + b'\r\nContent-Length: ' + str(len(body)).encode() + b'\r\n\r\n' + body)
        time.sleep(.3); s.close(); t.join(); self.idle(server); self.assertEqual(server.state.completed, 6)


if __name__ == '__main__': unittest.main()
