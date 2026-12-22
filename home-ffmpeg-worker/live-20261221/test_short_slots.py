import types, unittest
import pc_ffmpeg_worker as w
from pc_black_lead import analyze


class Room(unittest.TestCase):
    def worker(self, cpu, graphics, cap=12):
        return types.SimpleNamespace(busy={'cpu': cpu, 'gpu': 0}, config={'cpuWorkers': cap}, graphics=types.SimpleNamespace(active=graphics) if graphics is not None else None)

    def room(self, *a, slots=None, **k):
        old = w.read_gpu_turbo; w.read_gpu_turbo = lambda: {} if slots is None else {'shortSlots': slots}
        try: return w.Worker.cpu_room(self.worker(*a, **k))
        finally: w.read_gpu_turbo = old

    def test_rule(self):
        self.assertTrue(self.room(11, 11)); self.assertTrue(self.room(12, 12)); self.assertTrue(self.room(15, 12)); self.assertFalse(self.room(16, 12))
        self.assertFalse(self.room(12, 6)); self.assertFalse(self.room(12, 0)); self.assertFalse(self.room(12, None)); self.assertTrue(self.room(12, 9)); self.assertFalse(self.room(13, 9))

    def test_knob(self):
        self.assertFalse(self.room(12, 12, slots=0)); self.assertTrue(self.room(13, 12, slots=2)); self.assertFalse(self.room(14, 12, slots=2))
        for bad in (99, 'x', True, None): self.assertFalse(self.room(16, 12, slots=bad))


if __name__ == '__main__': unittest.main()
