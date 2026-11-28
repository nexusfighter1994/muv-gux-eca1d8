"""Encode temporary FX transition windows with libx264 ultrafast (2026-11-28).

fxtransitions/runner.py pipes rendered window frames into a temporary intermediate
file (`windows.mp4`) using `-preset medium` and `-movflags +faststart`. That file
is only a local intermediate consumed immediately by the same FX job's concat/remux
step (never streamed directly), so medium's lookahead and faststart's second-pass
moov rewrite only burn CPU under load.

Switches the intermediate window encoder to `-preset ultrafast` and drops
`-movflags +faststart`, while keeping CRF, colorspace/matrix tags, pixel format,
and thread count identical.
"""
import ast
from pathlib import Path
import sys

MARKER = '# vf-custom:fxtransitions-ultrafast-v1'
ANCHOR = 'class _Encoder:'
OLD_BLOCK = (
    "             '-c:v', 'libx264', '-preset', 'medium', '-crf', str(int(crf)),\n"
    "             '-pix_fmt', 'yuv420p', '-colorspace', tag, '-color_primaries', tag, '-color_trc', tag, '-color_range', 'tv',\n"
    "             '-threads', str(threads), '-an', '-movflags', '+faststart', path]),\n"
)
NEW_BLOCK = (
    "             '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', str(int(crf)),\n"
    "             '-pix_fmt', 'yuv420p', '-colorspace', tag, '-color_primaries', tag, '-color_trc', tag, '-color_range', 'tv',\n"
    "             '-threads', str(threads), '-an', path]),\n"
)


def patch_runner(text):
    if MARKER in text:
        if text.count(MARKER) != 1 or text.count(NEW_BLOCK) != 1:
            raise RuntimeError('FX transitions ultrafast marker or patched block invalid')
        return text
    if text.count(ANCHOR) != 1:
        raise RuntimeError('Native _Encoder anchor missing or ambiguous')
    enc_idx = text.index(ANCHOR)
    if text.count(NEW_BLOCK) == 1 and text.count(OLD_BLOCK) == 0 and text.index(NEW_BLOCK) > enc_idx:
        result = text.rstrip('\n') + '\n' + MARKER + '\n'
        ast.parse(result)
        return result
    if text.count(OLD_BLOCK) != 1 or text.index(OLD_BLOCK) < enc_idx:
        raise RuntimeError('Native FX transitions _Encoder ffmpeg block missing or ambiguous')
    result = text.replace(OLD_BLOCK, NEW_BLOCK, 1)
    if result.count(NEW_BLOCK) != 1 or result.replace(NEW_BLOCK, OLD_BLOCK, 1) != text:
        raise RuntimeError('FX transitions ultrafast patch verification failed')
    result = result.rstrip('\n') + '\n' + MARKER + '\n'
    ast.parse(result)
    return result


def install(path=Path('/app/engines/fflow/src/core/fxtransitions/runner.py')):
    target = Path(path)
    raw = target.read_bytes().decode('utf-8')
    crlf = '\r\n' in raw
    text = raw.replace('\r\n', '\n')
    patched = patch_runner(text)
    if patched != text:
        target.write_bytes((patched.replace('\n', '\r\n') if crlf else patched).encode('utf-8'))
    return {'fflow.fxWindowUltrafast': 'ok'}


if __name__ == '__main__':
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/app/engines/fflow/src/core/fxtransitions/runner.py')
    print(install(target))