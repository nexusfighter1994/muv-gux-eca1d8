import sys, types, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from warm_pool import GpuRecovery


class GpuRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.r = GpuRecovery(clock=lambda: self.now)

    def worker(self, gpu='full', backend=None):
        return types.SimpleNamespace(ready={'ready': True, 'gpu': gpu}, backend=backend)

    def test_child_on_the_cpu_is_replaced_and_tries_get_rarer(self):
        w = self.worker(backend='cpu')
        self.assertTrue(self.r.child(w))
        self.assertFalse(self.r.child(w))
        self.now += 21; self.assertTrue(self.r.child(w))
        self.now += 21; self.assertFalse(self.r.child(w))
        self.now += 20; self.assertTrue(self.r.child(w))
        for _ in range(10):
            self.now += 901; self.assertTrue(self.r.child(w))
        self.assertEqual(self.r.restarts, 13)

    def test_child_that_started_without_the_gpu_is_replaced(self):
        self.assertTrue(self.r.child(self.worker(gpu=False)))

    def test_healthy_or_not_started_child_is_left_alone(self):
        for w in (self.worker(), self.worker(backend='gpu'), self.worker(backend='gpu-rec'), types.SimpleNamespace(ready=None)):
            self.assertFalse(self.r.child(w))
        self.assertEqual(self.r.restarts, 0)

    def test_success_resets_the_waiting_time(self):
        w = self.worker(backend='cpu')
        self.assertTrue(self.r.child(w)); w.backend = 'gpu'; self.assertFalse(self.r.child(w))
        w.backend = 'cpu'; self.assertTrue(self.r.child(w))

    def test_host_only_restarted_when_everything_fails(self):
        self.assertFalse(self.r.host({}, {'done': 0, 'failed': 0}))
        self.assertFalse(self.r.host({'done': 5, 'failed': 1}, {'done': 9, 'failed': 9}))
        self.assertFalse(self.r.host({'done': 9, 'failed': 9}, {'done': 9, 'failed': 11}))
        self.assertTrue(self.r.host({'done': 9, 'failed': 9}, {'done': 9, 'failed': 12}))
        self.assertFalse(self.r.host({'done': 9, 'failed': 12}, {'done': 9, 'failed': 20}))


if __name__ == '__main__':
    unittest.main()
