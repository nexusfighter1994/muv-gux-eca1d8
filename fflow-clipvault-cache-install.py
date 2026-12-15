"""Let FFlow's source cache keep ClipVault clips (2026-12-15, owner: "Ja teste").

A colleague's audit and our own ClipVault access log showed the same thing: FFlow downloads a stored ClipVault clip
again for every job that uses it. 2 h on our server: 7,410 `GET /api/download/<id>` for 1,023 distinct files = 86 %
repeats; the median gap to the previous read of the same file was 0 s (parallel jobs on one clip), p90 92 s.

FFlow already has a source cache (src/cache/source_cache.py: on by default, 1 h TTL, 10 GB, flock per URL so parallel
misses share ONE download, hits are hard links), but `_source_cache_allowed_for_source` in src/storage/minio.py only
admits HeyGen URLs and audio. ClipVault answers every download with ETag and Last-Modified, so a cached copy is
revalidated against them on every use (the HEAD probe FFlow already sends today) and a changed file is fetched again.

This adds ClipVault download URLs (host containing "clipvault" or the host of VIDFORGE_CLIPVAULT_BASE_URL, path
/api/download/<id>) to the admitted sources; the validator requirement stays. Output files are byte-identical.
Off at run time without a restart: create /data/runtime/fflow-clipvault-cache-off (or FFLOW_CLIPVAULT_SOURCE_CACHE=0).
FFlow workers load the module at start: the change takes effect per worker after its next (graceful) restart.
"""
import ast

MARKER = '# vf-custom:fflow-clipvault-cache-v1'

DEF_ANCHOR = 'def _source_cache_allowed_for_source(\n'
RETURN_OLD = (
    '    return (\n'
    '        _is_heygen_url(source_url)\n'
    '        or _is_audio_content_type(content_type)\n'
    '        or _is_audio_url_path(source_url)\n'
    '    )\n'
)
RETURN_NEW = (
    '    return (\n'
    '        _is_heygen_url(source_url)\n'
    '        or _is_audio_content_type(content_type)\n'
    '        or _is_audio_url_path(source_url)\n'
    '        or _vf_is_clipvault_download(source_url)  ' + MARKER + '\n'
    '    )\n'
)
HELPER = MARKER + ''' (2026-12-15): ClipVault serves each stored clip under a fixed id with ETag and
# Last-Modified, but FFlow fetched it again for every job (86 % repeats). Its /api/download/<id> URLs may use the source
# cache; hits are still revalidated against ETag/Last-Modified. Off: /data/runtime/fflow-clipvault-cache-off.
_VF_CLIPVAULT_DOWNLOAD = re.compile(r"^/api/download/[A-Za-z0-9._-]+/?$")
_VF_CLIPVAULT_CACHE_OFF = Path("/data/runtime/fflow-clipvault-cache-off")


def _vf_is_clipvault_download(source_url: str) -> bool:
    import os as _vf_os

    if _vf_os.environ.get("FFLOW_CLIPVAULT_SOURCE_CACHE", "1").strip().lower() in ("0", "false", "no", "off"):
        return False
    try:
        if _VF_CLIPVAULT_CACHE_OFF.exists():
            return False
        parsed = urlparse(source_url)
        host = (parsed.hostname or "").lower()
        base = _vf_os.environ.get("VIDFORGE_CLIPVAULT_BASE_URL", "")
        base_host = (urlparse(base).hostname or "").lower() if base else ""
    except (ValueError, OSError):
        return False
    if not ("clipvault" in host or (base_host and host == base_host)):
        return False
    return bool(_VF_CLIPVAULT_DOWNLOAD.match(parsed.path or ""))


'''


def patch_storage(text):
    """Patch src/storage/minio.py. Returns the text unchanged when already patched."""
    if MARKER in text:
        if text.count(MARKER) != 2 or '_vf_is_clipvault_download(source_url)' not in text:
            raise RuntimeError('ClipVault cache marker present but incomplete')
        return text
    for needle in ('import re\n', 'from pathlib import Path\n', 'from urllib.parse import urlparse\n'):
        if needle not in text:
            raise RuntimeError('minio.py import changed: ' + needle.strip())
    if text.count(DEF_ANCHOR) != 1:
        raise RuntimeError('source cache admission function changed (def anchor)')
    start = text.index(DEF_ANCHOR)
    if text.count(RETURN_OLD) != 1 or text.index(RETURN_OLD) < start:
        raise RuntimeError('source cache admission function changed (return anchor)')
    text = text.replace(RETURN_OLD, RETURN_NEW, 1)
    text = text.replace(DEF_ANCHOR, HELPER + DEF_ANCHOR, 1)
    ast.parse(text)
    return text


if __name__ == '__main__':
    import sys
    from pathlib import Path as _P
    target = _P(sys.argv[1] if len(sys.argv) > 1 else '/app/engines/fflow/src/storage/minio.py')
    raw = target.read_bytes().decode('utf-8')
    crlf = '\r\n' in raw
    text = raw.replace('\r\n', '\n')
    patched = patch_storage(text)
    if patched == text:
        print('already patched')
    else:
        target.write_bytes((patched.replace('\n', '\r\n') if crlf else patched).encode('utf-8'))
        print('patched', target)
