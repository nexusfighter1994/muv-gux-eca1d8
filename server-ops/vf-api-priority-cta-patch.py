#!/usr/bin/env python3
"""vf-api-priority-cta-patch.py <vf-api-priority.py>  - v25f: whole-video Subscribe-CTA re-encode gets FINAL (idempotent)."""
import sys

p = sys.argv[1]
s = open(p).read()
MARK = "# v25f (2026-12-19): the final assembly"
if MARK in s:
    print("already patched")
    sys.exit(0)
a = '''def fflow_audio(cmd):
    """R6: None = leave alone, True = audio-only ffmpeg of an FFlow worker."""
'''
assert s.count(a) == 1, "anchor fflow_audio"
add = '''    # v25f (2026-12-19): the final assembly's Subscribe CTA falls back to re-encoding the WHOLE video with one libx264 thread
    # ("keyframe-window encode not usable ... re-encoding the whole video instead", input .../media/inputs/cta-clip-*.mov).
    # At nice 0 it got ~25 % of a core: an 18-min video needed ~2 h (owner: "Haengt der oder was tun die"). Last step of a
    # video, so it gets FINAL like the final mix and the safe join.
    if "/media/inputs/cta-clip-" in cmd and in_order(cmd, "ffmpeg", "libx264"):
        return True
'''
s = s.replace(a, a + add)
s = s.replace('VERSION = "v25e"', 'VERSION = "v25f"')
s = s.replace("  R6 audio-only ffmpeg of the FFlow workers at nice 0 -> FINAL (once per process)",
              "  R6 audio-only ffmpeg of the FFlow workers at nice 0 -> FINAL (once per process); v25f: also the whole-video CTA re-encode")
compile(s, p, "exec")
open(p, "w").write(s)
print("patched")
