"""fx-seek-decode-v1 must deliver exactly the bytes of the stock decoder. Needs ffmpeg. The stock runner.py is taken from
VF_FX_SRC (folder that contains src/core/fxtransitions) or the container."""
import importlib, os, random, subprocess, sys, tempfile, unittest
from pathlib import Path
SRC = os.environ.get('VF_FX_SRC', '/app/engines/fflow'); sys.path.insert(0, SRC)
import runpy
patch = runpy.run_path(str(Path(__file__).resolve().parent.parent / 'fx-seek-decode-install.py'))['patch_runner']
R = importlib.import_module('src.core.fxtransitions.runner')
if not hasattr(R, '_SeekDecoder'):
    exec(compile(patch(Path(R.__file__).read_text(encoding='utf-8')), R.__file__, 'exec'), R.__dict__)
T = Path(tempfile.mkdtemp())


def make(name, seconds=30, rate=24, extra=(), size='320x180'):
    f = T / name
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=size={size}:rate={rate}', '-t', str(seconds), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', *extra, str(f)], check=True)
    return f


def frames(cls, f, windows):
    i = R.probe_video(str(f)); d = cls(str(f), windows, i['width'], i['height'], i['fps'], i['start'], i['colorspace'], threads=2)
    try: return [[x.tobytes() for x in d.read(w['end'] - w['start'])] for w in windows], d
    finally: d.close()


def w(*starts, n=24): return [{'id': str(i), 'effect': 'crossfade', 'start': s, 'cut': s + n // 2, 'end': s + n} for i, s in enumerate(starts)]


class Same(unittest.TestCase):
    def same(self, f, windows, fallbacks=0):
        a, _ = frames(R._Decoder, f, windows); b, d = frames(R._SeekDecoder, f, windows)
        self.assertEqual([len(x) for x in a], [len(x) for x in b]); self.assertTrue(a == b, 'frames differ'); self.assertEqual(d.fallbacks, fallbacks); return a

    def test_normal_long_gop_and_many_windows(self):
        f = make('a.mp4'); r = random.Random(3)
        for windows in (w(0), w(1), w(690), w(100, 400), w(100, 130, 160, 650), w(12, 330, 480, 690)): self.assertEqual(sum(map(len, self.same(f, windows))), 24 * len(windows))
        for _ in range(5): self.same(f, w(*sorted(r.sample(range(0, 28), 4)) , n=20) if False else w(*[x * 24 + r.randrange(4) for x in sorted(r.sample(range(0, 28), 4))], n=20))

    def test_short_gop_no_bframes_and_other_rates(self):
        self.same(make('b.mp4', extra=('-g', '24', '-bf', '0')), w(200, 500)); self.same(make('c.mp4', rate=30), w(300, 700)); self.same(make('d.mp4', rate='30000/1001'), w(300, 700))

    def test_start_offset_open_gop_and_joined_parts(self):
        self.same(make('e.mp4', extra=('-output_ts_offset', '1.4', '-avoid_negative_ts', 'disabled')), w(300, 600))
        self.same(make('f.mp4', extra=('-x264-params', 'open-gop=1:keyint=48')), w(300, 600))
        parts = [make(f'p{i}.mp4', seconds=7, extra=e) for i, e in enumerate(((), ('-crf', '35'), ('-bf', '3'), ()))]
        (T / 'l.txt').write_text(''.join(f"file '{p.as_posix()}'\n" for p in parts)); j = T / 'j.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(T / 'l.txt'), '-c', 'copy', str(j)], check=True); self.same(j, w(150, 330, 500, 640))

    def test_video_shorter_than_the_window(self):
        a = self.same(make('g.mp4', seconds=20), w(300, 470), fallbacks=1); self.assertEqual([len(x) for x in a], [24, 10])

    def test_switch(self):
        R.SEEK_OFF = str(T / 'off'); f = make('h.mp4', seconds=3); i = R.probe_video(str(f))
        for kind in (R._SeekDecoder, R._Decoder):
            d = R._open_decoder(str(f), w(10), 320, 180, 24.0); self.assertIs(type(d), kind); d.close(); (T / 'off').write_text('')

    def test_patch_twice_and_changed_source(self):
        with self.assertRaises(RuntimeError): patch('x = 1\n')


if __name__ == '__main__': unittest.main()
