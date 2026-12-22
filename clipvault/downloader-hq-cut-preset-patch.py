"""clipvault-hq-cut-preset-v1 (2026-12-21, owner: "Ja veryfast"): ClipVault's hq_cut encode runs x264 veryfast crf 15 instead
of medium crf 16. Three 1080p clips of 4 s: 12.7 -> 4.5 cpu-s on average, SSIM -0.0002 to -0.0008, same file size.
Knob /app/data/cv-hq-cut-preset (read at the start of every download process): "medium 16" = as before.
usage: python downloader-hq-cut-preset-patch.py <live/downloader.py> [--check]   (written in place: the file is bind-mounted)"""
import ast, sys

MARK = '# vf-custom:clipvault-hq-cut-preset-v1'
OLD = '''HQ_CUT_FFMPEG_OUTPUT_ARGS = (
    "-c:v", "libx264", "-crf", "16", "-preset", "medium",
'''
NEW = MARK + '''
def _vf_hq_cut_preset() -> tuple[str, str]:
    """(preset, crf) for hq_cut: knob file "<preset> <crf>", else veryfast 15."""
    try:
        with open("/app/data/cv-hq-cut-preset", encoding="utf-8") as _handle:
            preset, crf = _handle.read().split()
        if preset in ("ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow") and 10 <= int(crf) <= 24:
            return preset, str(int(crf))
    except (OSError, ValueError):
        pass
    return "veryfast", "15"


_VF_HQ_CUT_PRESET, _VF_HQ_CUT_CRF = _vf_hq_cut_preset()
HQ_CUT_FFMPEG_OUTPUT_ARGS = (
    "-c:v", "libx264", "-crf", _VF_HQ_CUT_CRF, "-preset", _VF_HQ_CUT_PRESET,
'''


def patch(text):
    if MARK in text: return text
    if text.count(OLD) != 1: raise SystemExit('anchor found %d times' % text.count(OLD))
    text = text.replace(OLD, NEW); ast.parse(text)
    return text


if __name__ == '__main__':
    path = sys.argv[1]; old = open(path, encoding='utf-8').read(); new = patch(old)
    print('already patched' if new == old else 'would change' if '--check' in sys.argv else 'changed')
    if new != old and '--check' not in sys.argv:
        with open(path, 'r+', encoding='utf-8') as f: f.write(new); f.truncate()   # same inode
