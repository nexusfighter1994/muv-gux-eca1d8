"""Seek to the FX transition windows instead of decoding the whole chunk (2026-12-21, owner: "vorallem am server was du
verschnellern kannst?").

fxtransitions/runner.py reads two or three windows of ~1 s out of a chunk of 10-60 s with ONE ffmpeg that decodes every frame
of the chunk (select=between(t,...)): up to 40 s per chunk on the full server. Now windows that lie close together form a
group; per group one ffmpeg seeks to the key frame before it (-noaccurate_seek; its clock then starts at the seek point, so
the select times are the stock ones minus that point and pick the same frames) and stops after the last frame it needs. The frames are the same
bytes. If a group ever delivers fewer frames than asked for, the stock decoder takes over for the rest.
Off: /data/runtime/vf-fx-seek.off (read per run). usage: python fx-seek-decode-install.py <runner.py>"""
import ast
import sys
from pathlib import Path

MARKER = '# vf-custom:fx-seek-decode-v1'
ANCHOR = '\n\nclass _Encoder:\n'
OLD = "    decoder = _Decoder(spec['input'], windows, "
NEW = "    decoder = _open_decoder(spec['input'], windows, "
CODE = '''

''' + MARKER + '''
SEEK_OFF = '/data/runtime/vf-fx-seek.off'
SEEK_GAP_S = 6.0     # windows closer than this share one decoder: a new seek costs up to one key-frame distance
SEEK_MARGIN_S = 0.5


class _SeekDecoder:
    """Same frames as _Decoder, but only the part of the file around each group of windows is decoded."""

    def __init__(self, path, windows, width, height, fps, start=0.0, colorspace=None, threads=4):
        self.args = (path, width, height, fps, start, colorspace, threads)
        self.pending = [dict(w) for w in windows]
        self.groups, group = [], []
        for w in self.pending:
            if group and (int(w['start']) - int(group[-1]['end'])) / fps > SEEK_GAP_S:
                self.groups.append(group)
                group = []
            group.append(w)
        if group:
            self.groups.append(group)
        self.left = 0          # frames the current group still owes
        self.inner = None
        self.fallbacks = 0

    def _open(self, group):
        path, width, height, fps, start, colorspace, threads = self.args
        inner = _Decoder.__new__(_Decoder)
        inner.size = width * height * 3
        inner.shape = (height, width, 3)
        half = 0.5 / fps
        seek = round(start + int(group[0]['start']) / fps - SEEK_MARGIN_S, 3)
        if seek <= 1.0:
            seek = 0.0
        terms = '+'.join(
            f"between(t\\\\,{start + int(w['start']) / fps - half - seek:.6f}\\\\,{start + (int(w['end']) - 1) / fps + half - seek:.6f})"
            for w in group)
        self.left = sum(int(w['end']) - int(w['start']) for w in group)
        matrix, _ = yuv_matrix(height, colorspace)
        head = ['-ss', f'{seek:.3f}', '-noaccurate_seek'] if seek else []
        inner.proc = subprocess.Popen(
            ['ffmpeg', '-v', 'error', '-nostdin', '-filter_threads', str(threads), '-threads', str(threads), *head, '-i', path, '-map', '0:v:0', '-vf',
             f"select='{terms}',scale=in_color_matrix={matrix}:in_range=tv:out_range=pc:{ROUND_TRIP},format=bgr24",
             '-fps_mode', 'passthrough', '-frames:v', str(self.left), '-threads', str(threads), '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=inner.size * 2,
        )
        return inner

    def read(self, count):
        window = self.pending.pop(0) if self.pending else None
        if self.groups is not None and self.left == 0 and self.groups:
            if self.inner is not None:
                self.inner.close()
            self.inner = self._open(self.groups.pop(0))
        frames = self.inner.read(count) if self.inner is not None else []
        if self.groups is not None:
            self.left -= len(frames)
            if len(frames) < count and window is not None:  # never guess: the stock decoder reads this window and the rest
                self.fallbacks += 1
                print(f'fx-seek: {len(frames)}/{count} frames, whole-file decode instead', file=sys.stderr)
                self.inner.close()
                path, width, height, fps, start, colorspace, threads = self.args
                self.groups, self.left = None, 0
                self.inner = _Decoder(path, [window, *self.pending], width, height, fps, start, colorspace, threads=threads)
                frames = self.inner.read(count)
        return frames

    def close(self):
        if self.inner is not None:
            self.inner.close()


def _open_decoder(path, windows, width, height, fps, start=0.0, colorspace=None, threads=4):
    kind = _Decoder if os.path.exists(SEEK_OFF) else _SeekDecoder
    return kind(path, windows, width, height, fps, start, colorspace, threads=threads)
'''


def patch_runner(text):
    if MARKER in text:
        if text.count(MARKER) != 1 or text.count(NEW) != 1:
            raise RuntimeError('fx seek: marker present but patch incomplete')
        return text
    if text.count(ANCHOR) != 1 or text.count(OLD) != 1 or "'-fps_mode', 'passthrough'" not in text:
        raise RuntimeError('fx seek: anchors changed')
    result = text.replace(ANCHOR, CODE + ANCHOR).replace(OLD, NEW)
    ast.parse(result)
    return result


if __name__ == '__main__':
    path = Path(sys.argv[1])
    old = path.read_text(encoding='utf-8')
    new = patch_runner(old)
    if new != old:
        path.write_text(new, encoding='utf-8', newline='\n')
    print('changed' if new != old else 'unchanged')
