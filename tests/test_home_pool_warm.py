"""pc_home_pool.py warm knob (pool-warm-knob-v1). The pure part of the module is executed alone (it imports fflow)."""
import json, os, tempfile, unittest
from pathlib import Path
SRC = Path(os.environ.get('HOME_POOL', Path(__file__).resolve().parent.parent / 'fflow' / 'pc_home_pool.py')).read_text(encoding='utf-8')
ns = {'json': json, 'Path': Path}
exec(SRC[SRC.index('def restart_delay'):SRC.index('def native_worker_environment')], ns)


class Warm(unittest.TestCase):
    def test_reader(self):
        old = {'warm': 2, 'min': 0, 'shrinkAfter': 30}
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / 'w.json'
            self.assertEqual(ns['read_pool_knobs'](f), old)
            for body, want in (('{"warm": 6}', {**old, 'warm': 6}), ('{"warm": 13, "min": 28}', {**old, 'min': 28}),
                               ('{"min": 41, "shrinkAfter": 300}', {**old, 'shrinkAfter': 300}), ('{"warm": true}', old),
                               ('{"min": -1}', old), ('[]', old), ('x', old)):
                f.write_text(body); self.assertEqual(ns['read_pool_knobs'](f), want, body)

    def test_minimum_keeps_idle_consumers_but_never_above_the_ceiling(self):
        p = ns['ElasticHomePoolTarget'](); p.minimum, p.shrink_after = 28, 300
        self.assertEqual(p.update(40, 0, 0), 28, 'full at once after a start')
        self.assertEqual(p.update(40, 33, 10), 35)
        self.assertEqual(p.update(40, 1, 20), 35)
        self.assertEqual(p.update(40, 1, 200), 35, 'a lull does not shrink it')
        self.assertEqual(p.update(40, 1, 321), 28, 'after shrinkAfter back to the minimum')
        self.assertEqual(p.update(15, 1, 322), 15)
        self.assertEqual(p.update(0, 1, 323), 0, 'Home away')

    def test_target_follows_the_reserve_and_ceiling(self):
        p = ns['ElasticHomePoolTarget']()
        self.assertEqual(p.update(40, 16, 0), 18)
        p.warm = 6
        self.assertEqual(p.update(40, 16, 1), 22)
        self.assertEqual(p.update(24, 20, 2), 24, 'never above the ceiling')
        self.assertEqual(p.update(0, 20, 3), 0, 'Home away: no workers')

    def test_lower_reserve_shrinks_after_the_wait_only(self):
        p = ns['ElasticHomePoolTarget'](); p.warm = 8
        self.assertEqual(p.update(40, 10, 0), 18)
        p.warm = 2
        self.assertEqual(p.update(40, 10, 1), 18)
        self.assertEqual(p.update(40, 10, 32), 12)


if __name__ == '__main__':
    unittest.main()
