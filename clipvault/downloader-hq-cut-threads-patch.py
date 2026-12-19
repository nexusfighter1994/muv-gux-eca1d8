#!/usr/bin/env python3
"""downloader-hq-cut-threads-patch.py <downloader.py> [--check]

ClipVault mod `clipvault-hq-cut-threads-v1` (owner OK 19.12.2026: "Encoder auf 4 ok!").

Why: every `hq_cut` section download re-encodes with libx264 and no thread limit. On the 16-core server one
1080p60 job then runs ~84 threads and holds ~1.1 GB; 35 parallel downloads took ClipVault to 17.5 GB and the
kernel ran out of memory twice on 18.12.2026 (19:36Z killed the VidForge API, 23:55Z the image search).
Measured on a 1080p60 sample (19.12.2026, two rounds): default 1091 MB peak, `-threads 4` 672 MB (-38 %),
same CPU seconds (120 s), same output size (35.5 MB). One job alone takes about twice as long.

What: `-threads N` is added to HQ_CUT_FFMPEG_OUTPUT_ARGS (both uses: the yt-dlp section download and the local
trim). N comes from the file /app/data/cv-hq-cut-threads (read by every download child at its start, so a change
is live for the next download), else env CLIPVAULT_HQ_CUT_THREADS, else 4. 0 = no limit (upstream behaviour).

The file is bind-mounted as a single file: it is rewritten in place (same inode). No restart is needed, each
download runs in a fresh child process that imports this module.
After a ClipVault upstream update: run this again on the new downloader.py (the anchor fails loudly).
"""
import sys

MARK = "# vf-custom:clipvault-hq-cut-threads-v1"
ANCHOR = '''HQ_CUT_FFMPEG_OUTPUT_ARGS = (
    "-c:v", "libx264", "-crf", "16", "-preset", "medium",
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart",
)
'''
NEW = MARK + '''
def _vf_hq_cut_threads() -> int:
    """Encoder threads for hq_cut: knob file, else env, else 4. 0 = no limit."""
    import os as _os
    value = None
    try:
        with open("/app/data/cv-hq-cut-threads", encoding="utf-8") as _handle:
            value = _handle.read().strip()
    except OSError:
        value = _os.environ.get("CLIPVAULT_HQ_CUT_THREADS")
    try:
        threads = int(value) if value not in (None, "") else 4
    except ValueError:
        threads = 4
    return threads if 0 <= threads <= 64 else 4


_VF_HQ_CUT_THREADS = _vf_hq_cut_threads()
HQ_CUT_FFMPEG_OUTPUT_ARGS = (
    "-c:v", "libx264", "-crf", "16", "-preset", "medium",
    *(("-threads", str(_VF_HQ_CUT_THREADS)) if _VF_HQ_CUT_THREADS > 0 else ()),
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart",
)
'''


def patch(text: str) -> str:
    if MARK in text:
        return text
    if text.count(ANCHOR) != 1:
        raise SystemExit("anchor HQ_CUT_FFMPEG_OUTPUT_ARGS not found exactly once (%d)" % text.count(ANCHOR))
    return text.replace(ANCHOR, NEW)


def main() -> None:
    path = sys.argv[1]
    with open(path, encoding="utf-8", newline="") as handle:
        text = handle.read()
    if "--check" in sys.argv:
        print("patched" if MARK in text else "not patched")
        return
    new = patch(text)
    if new == text:
        print("already patched")
        return
    compile(new, path, "exec")
    # in place: the file is a single-file bind mount, a rename would leave the container on the old inode
    with open(path, "r+", encoding="utf-8", newline="") as handle:
        handle.seek(0)
        handle.write(new)
        handle.truncate()
    print("patched")


if __name__ == "__main__":
    main()
