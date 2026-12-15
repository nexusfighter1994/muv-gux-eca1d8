import base64
import json
from pathlib import Path
import sys
import threading
import time
import types
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'motion-offload'))
from adapter import make_adapter
from transport import MotionService
from service import make_map_service

def worker():
    return types.SimpleNamespace(lock=threading.RLock(), stopping=threading.Event(), ready=True,
        config={'enabled': True, 'cpuWorkers': 2, 'gpuWorkers': 2}, busy={'cpu': 0, 'gpu': 0})

class SharedServices(unittest.TestCase):
    def test_one_gate_even_when_two_cpu_gpu_slots_are_free(self):
        w = worker()
        command = [sys.executable, '-c', 'import json,sys,time; p=json.load(sys.stdin); time.sleep(.35); print(json.dumps({"id":p["id"]}))']
        motion = make_adapter(w, command, 'test')
        maps = make_map_service(MotionService, command, 'test', motion)
        self.assertIs(maps.slot, motion.slot)
        self.assertIs(maps.acquire_gpu, motion.acquire_gpu)
        errors = []
        def render():
            try: motion.render({'id': 'a' * 32, 'contract': 'test', 'timeoutMs': 2000})
            except BaseException as error: errors.append(error)
        thread = threading.Thread(target=render)
        thread.start()
        deadline = time.monotonic() + 3
        while w.busy['gpu'] != 1 and time.monotonic() < deadline: time.sleep(.005)
        try:
            self.assertEqual(w.busy, {'cpu': 1, 'gpu': 1})
            with self.assertRaisesRegex(RuntimeError, 'busy'):
                maps.render({'id': 'b' * 32, 'contract': 'test', 'timeoutMs': 2000})
            self.assertEqual(w.busy, {'cpu': 1, 'gpu': 1})
        finally: thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertFalse(errors)
        self.assertEqual(w.busy, {'cpu': 0, 'gpu': 0})
        maps.render({'id': 'c' * 32, 'contract': 'test', 'timeoutMs': 2000})
        self.assertEqual(w.busy, {'cpu': 0, 'gpu': 0})

    def test_existing_worker_cpu_or_gpu_budget_still_blocks_maps(self):
        for kind in ('cpu', 'gpu'):
            w = worker()
            w.busy[kind] = 2
            motion = make_adapter(w, [], 'test')
            maps = make_map_service(MotionService, [], 'test', motion)
            with self.assertRaisesRegex(RuntimeError, 'unavailable'):
                maps.render({'id': 'd' * 32, 'contract': 'test'})
            self.assertFalse(maps.slot.locked())
            self.assertEqual(w.busy[kind], 2)

    def test_real_map_stdin_process_with_existing_shared_budget(self):
        runtime = json.loads((HERE / 'runtime.json').read_text())
        original = json.loads((HERE.parent / 'map-runtime/one-map-receipt.json').read_text())['params']
        pin = Path(original['markers'][0]['image_path']).read_bytes()
        original['markers'][0]['image_path'] = 'pin-0.png'
        import hashlib
        payload = {'version': 1, 'id': 'e' * 32, 'contract': runtime['contract'],
            'params': original, 'look': 'paper', 'language': 'German', 'timeoutMs': 45000,
            'assets': [{'filename': 'pin-0.png', 'sha256': hashlib.sha256(pin).hexdigest(), 'data': base64.b64encode(pin).decode()}]}
        w = worker()
        motion = make_adapter(w, [], runtime['contract'])
        maps = make_map_service(MotionService, [runtime['node'], str(HERE / 'worker.mjs'), str(HERE / 'runtime.json')], runtime['contract'], motion)
        try: result = maps.render(payload)
        finally: maps.close(); motion.close()
        self.assertTrue(result['cleanupConfirmed'])
        self.assertEqual(result['backend'], 'Vulkan GPU')
        self.assertEqual(w.busy, {'cpu': 0, 'gpu': 0})
        self.assertFalse(maps.slot.locked())
        data = base64.b64decode(result.pop('data'), validate=True)
        self.assertEqual(hashlib.sha256(data).hexdigest(), result['sha256'])
        (HERE / 'stdin-paper.mp4').write_bytes(data)
        (HERE / 'shared-service-proof.json').write_text(json.dumps({'result': result,
            'sharedExtraSlots': 1, 'sameSlotObject': maps.slot is motion.slot,
            'workerBusyAfter': w.busy}, indent=2))

    def test_factory_rejects_unshared_callback(self):
        with self.assertRaises(ValueError): make_map_service(MotionService, [], 'test', lambda: None)

if __name__ == '__main__': unittest.main()
