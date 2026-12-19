#!/usr/bin/env python3
"""downloader-ejs-player-cache-patch.py <downloader.py> [--check]

ClipVault mod `clipvault-ejs-player-cache-v1` (owner OK 19.12.2026: "Versuche mal obs was bringt und clipvault
trotzdem so stabil bleibt wie jetzt").

Why: yt-dlp solves YouTube's JS challenges with deno. For every video it hands deno the full raw player
(~2.5 MB) and deno parses and preprocesses it again (~3.3 CPU-s per call, ~110 calls/min, ~2.3 of 16 server
cores on 19.12.2026). yt-dlp can cache the preprocessed player per player URL, but ships it switched off
("files are large and we do not support rotation", EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = False).
With a cache hit yt-dlp also skips downloading the player through the proxy.

What: at import of downloader.py the class flag is set to True, and cached players beyond the newest
KEEP (8) are removed from yt-dlp's cache section `challenge-solver` (the rotation upstream lacks; only files
whose name contains "player", never the solver scripts). Lives in the bind-mounted downloader.py, so it
survives yt-dlp auto-updates and container recreation. Download children import it fresh (live at once);
the main app.server process imports downloader.py too and picks it up at its next start.

Knob: file /app/data/cv-ejs-player-cache ("0" = off, upstream behaviour), else env
CLIPVAULT_EJS_PLAYER_CACHE, else on. After a ClipVault upstream update: run this again (anchor fails loudly).
"""
import sys

MARK = "# vf-custom:clipvault-ejs-player-cache-v1"
ANCHOR = "import yt_dlp\nfrom yt_dlp.utils import download_range_func\n"
NEW = ANCHOR + MARK + '''
def _vf_ejs_player_cache(keep: int = 8) -> None:
    """Turn on yt-dlp's preprocessed-player cache for the deno challenge solver, with rotation."""
    import glob as _glob
    import os as _os
    try:
        with open("/app/data/cv-ejs-player-cache", encoding="utf-8") as _handle:
            value = _handle.read().strip()
    except OSError:
        value = _os.environ.get("CLIPVAULT_EJS_PLAYER_CACHE", "1").strip()
    if value == "0":
        return
    try:
        from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
    except Exception:
        return
    EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True
    try:
        base = _os.environ.get("XDG_CACHE_HOME") or _os.path.expanduser("~/.cache")
        files = _glob.glob(_os.path.join(base, "yt-dlp", "challenge-solver", "*player*"))
        files.sort(key=_os.path.getmtime, reverse=True)
        for _old in files[keep:]:
            try:
                _os.remove(_old)
            except OSError:
                pass
    except Exception:
        pass


_vf_ejs_player_cache()
# end vf-custom:clipvault-ejs-player-cache-v1
'''


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    path = sys.argv[1]
    check = "--check" in sys.argv[2:]
    with open(path, encoding="utf-8", newline="") as handle:
        text = handle.read()
    if MARK in text:
        print("already patched:", path)
        return 0
    if text.count(ANCHOR) != 1:
        print("ANCHOR NOT FOUND (upstream changed): import yt_dlp / download_range_func block", file=sys.stderr)
        return 1
    if check:
        print("not patched (anchor ok):", path)
        return 3
    new_text = text.replace(ANCHOR, NEW)
    compile(new_text, path, "exec")
    # single-file bind mount: rewrite in place, keep the inode
    with open(path, "r+", encoding="utf-8", newline="") as handle:
        handle.seek(0)
        handle.write(new_text)
        handle.truncate()
    print("patched:", path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
