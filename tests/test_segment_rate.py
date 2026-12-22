import importlib.util, unittest
from pathlib import Path
H = Path(__file__).resolve().parent.parent
def load(n, p):
    s = importlib.util.spec_from_file_location(n, p); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
R, I = load('r', H / 'server-ops' / 'vf-segment-rate.py'), load('i', H / 'segment-rate-install.py')
class T(unittest.TestCase):
    def test_rates(self):
        now = 1797880000; mk = lambda mins, n: [R.iso(now - mins * 60) + '.123Z'] * n
        r = R.rates(mk(5, 120) + mk(15, 80) + mk(25, 40) + mk(115, 10) + mk(125, 99), now)
        self.assertEqual((r['m10'], r['prev10'], r['m30']), (12.0, 8.0, 8.0)); self.assertEqual(r['hist'][-3:], [4.0, 8.0, 12.0]); self.assertEqual(r['hist'][0], 1.0); self.assertEqual(len(r['hist']), 12)
        self.assertEqual(R.rates([], now)['m10'], 0.0)
    def test_html(self):
        a = I.patch_html('<head></head><body></body>'); self.assertIn('vf-segment-rate.js?v=sr4', a); self.assertEqual(I.patch_html(a.replace('sr4', 'sr1')), a); self.assertEqual(I.patch_html(a), a)
        with self.assertRaises(RuntimeError): I.patch_html('<body></body>')
unittest.main()
