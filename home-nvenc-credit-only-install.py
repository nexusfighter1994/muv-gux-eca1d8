#!/usr/bin/env python3
"""vf-custom:nvenc-credit-only-v1 (2026-12-19, owner: "Ja mach").

Home worker: credit overlays WITHOUT a crop/scale in front ("-vf drawtext=textfile='@credit.txt'...", x264 CRF 17)
were the last full-HD encodes left on the Home CPU (178 jobs/h, ~20 CPU-s each = ~1 thread). The worker already
sends "crop/scale + credit" to NVENC; the credit-only shape was shut out because nothing in its filter guarantees
the output size. This patch lets it through when the SOURCE itself already meets the output contract
(one video stream, yuv420p, even size up to 1920x1080); frame rate and time base are forced by the encode tail.

A/B on 5 real jobs (lossless reference): x264 CRF 17 102.7 CPU-s / 21.1 MB / SSIM 0.9893-0.9972,
NVENC QP 20 12.1 CPU-s / 24.8 MB / 0.9883-0.9961. The worker's own spot check (x264 vs NVENC, floor 0.96): 0.984-0.995.

v2 (same day): the source must also carry an explicit 1:1 pixel aspect ratio (see the guard).

Off switch (live, no restart): create runtime/nvenc-credit-only.off next to the worker.
Usage: python home-nvenc-credit-only-install.py <pc_nvenc_high.py> [--check]
Idempotent; fails loudly when an anchor is missing. The worker loads the module at start: restart it afterwards.
"""
import sys
from pathlib import Path

MARK = 'vf-custom:nvenc-credit-only-v1'

A1 = "def nvenc_high_argv(argv):\n"
B1 = '''# vf-custom:nvenc-credit-only-v1 (2026-12-19): the credit drawtext alone, no crop/scale in front. It keeps the
# frame size, so only normalized_candidate() may allow it, after it has probed the source.
_CREDIT_ONLY_OFF = Path(__file__).resolve().parent / 'runtime' / 'nvenc-credit-only.off'


def _native_crf17_credit_only(argv):
    if len(argv) != 26:
        return False
    try:
        from pc_ffmpeg_protocol import parse_prepared_credit_filter
    except ImportError:
        return False
    spec = parse_prepared_credit_filter(argv[4])
    if not spec or spec['font_ref'] != '@credit.ttf' or spec['prefix'] != '':
        return False
    # Reuse the exact native normalization argv contract; only the filter differs.
    base = list(argv)
    base[4] = 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080'
    return _native_crf17_normalization(base)


def _credit_only_source_ok(source):
    # vf-custom:nvenc-credit-only-v2: the pixel aspect ratio must be an explicit 1:1. For a source without one
    # x264 writes none and NVENC writes 1:1, which the sampled verify_pair() counts as a contract mismatch
    # (seen live 2026-12-19 11:44:33Z, nvenc_reference_contract_sample_aspect_ratio) and that pauses NVENC.
    width, height = source.get('width'), source.get('height')
    return (source.get('pix_fmt') == 'yuv420p' and source.get('sample_aspect_ratio') == '1:1'
            and type(width) is int and type(height) is int
            and 0 < width <= 1920 and 0 < height <= 1080 and width % 2 == 0 and height % 2 == 0)


def nvenc_high_argv(argv, *, credit_only=False):
'''
A2 = '''                _native_crf17_normalization(argv) or _native_crf17_credit(argv))):
'''
B2 = '''                _native_crf17_normalization(argv) or _native_crf17_credit(argv)
                or credit_only and _native_crf17_credit_only(argv))):
'''
A3 = '''    candidate = nvenc_high_argv(argv)
    if candidate is not None:
        return candidate
'''
B3 = A3 + '''    # vf-custom:nvenc-credit-only-v1: credit drawtext without crop/scale, source already in the output contract.
    if _native_crf17_credit_only(argv):
        try:
            if _CREDIT_ONLY_OFF.exists():
                return None
            cache_key = source_digest if _valid_digest(source_digest) else None
            source = video_stream(_probe_media_cached(directory / argv[2], ffmpeg_runner, cache_key))
            return nvenc_high_argv(argv, credit_only=True) if _credit_only_source_ok(source) else None
        except Exception:
            return None
'''


OLD_GUARD = '''def _credit_only_source_ok(source):
    width, height = source.get('width'), source.get('height')
    return (source.get('pix_fmt') == 'yuv420p' and type(width) is int and type(height) is int
            and 0 < width <= 1920 and 0 < height <= 1080 and width % 2 == 0 and height % 2 == 0)
'''
NEW_GUARD = '''def _credit_only_source_ok(source):
    # vf-custom:nvenc-credit-only-v2: the pixel aspect ratio must be an explicit 1:1. For a source without one
    # x264 writes none and NVENC writes 1:1, which the sampled verify_pair() counts as a contract mismatch
    # (seen live 2026-12-19 11:44:33Z, nvenc_reference_contract_sample_aspect_ratio) and that pauses NVENC.
    width, height = source.get('width'), source.get('height')
    return (source.get('pix_fmt') == 'yuv420p' and source.get('sample_aspect_ratio') == '1:1'
            and type(width) is int and type(height) is int
            and 0 < width <= 1920 and 0 < height <= 1080 and width % 2 == 0 and height % 2 == 0)
'''
MARK2 = 'vf-custom:nvenc-credit-only-v2'


def patch(text):
    if MARK2 in text:
        return text, False
    if MARK in text:  # v1 installed: only the source guard changes
        eol = '\r\n' if '\r\n' in text else '\n'
        body = text.replace('\r\n', '\n')
        if body.count(OLD_GUARD) != 1:
            raise SystemExit('v1 guard not found exactly once')
        return body.replace(OLD_GUARD, NEW_GUARD).replace('\n', eol), True
    eol = '\r\n' if '\r\n' in text else '\n'
    body = text.replace('\r\n', '\n')
    for old, new in ((A1, B1), (A2, B2), (A3, B3)):
        if body.count(old) != 1:
            raise SystemExit('anchor not found exactly once: ' + old.strip().splitlines()[0])
        body = body.replace(old, new)
    return body.replace('\n', eol), True


def main():
    path = Path(sys.argv[1])
    raw = path.read_bytes().decode('utf-8')
    new, changed = patch(raw)
    compile(new, str(path), 'exec')
    if '--check' in sys.argv:
        print('would patch' if changed else 'already patched')
        return
    if changed:
        backup = path.with_name(path.name + ('.before-credit-only-v2-20261219' if MARK in raw else '.before-credit-only-20261219'))
        if not backup.exists():
            backup.write_bytes(raw.encode('utf-8'))
        path.write_bytes(new.encode('utf-8'))
    print('patched' if changed else 'already patched')


if __name__ == '__main__':
    main()
