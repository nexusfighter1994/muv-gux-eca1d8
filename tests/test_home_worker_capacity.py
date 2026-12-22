"""home_worker_capacity(): a limit above 50 must not fall to 1 (home-limit-over50-v1, 2026-12-21)."""
import json, os, tempfile, unittest
from pathlib import Path
SRC = Path(os.environ.get('HOME_QUEUE', Path(__file__).resolve().parent.parent / 'fflow' / 'pc_home_queue.py')).read_text(encoding='utf-8')
BODY = SRC[SRC.index('def home_worker_capacity'):SRC.index('def install_home_consumer')]


class Capacity(unittest.TestCase):
    def cap(self, body, worker='1', enabled=True):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / 'a.json'
            if body is not None: f.write_text(body)
            ns = {'json': json, 'os': type('O', (), {'environ': {'VF_HOME_WORKER': worker}}), 'Path': lambda _: f, 'mod_enabled': lambda _: enabled}
            exec(BODY, ns); return ns['home_worker_capacity']()

    def test_values(self):
        for extra, want in ((0, 1), (1, 1), (42, 42), (50, 50), (51, 51), (53, 53), (72, 72), (500, 120)):
            self.assertEqual(self.cap(json.dumps({'extra': extra})), want, extra)

    def test_invalid_stays_at_one_and_other_workers_get_none(self):
        for body in (None, 'x', '{}', '{"extra": "48"}', '{"extra": -3}', '{"extra": true}', '{"extra": 48.5}'):
            self.assertEqual(self.cap(body), 1, body)
        self.assertEqual(self.cap('{"extra": 48}', worker='0'), 0)
        self.assertEqual(self.cap('{"extra": 48}', enabled=False), 0)


if __name__ == '__main__':
    unittest.main()
