"""vf-custom:scene-source-cache-v1 (2026-12-15, owner: "Ja mach").

The Home scene path (pc_scene_graphics_cli.py, one fresh process per scene request) fetched every clip straight from
ClipVault, past the FFlow source cache that fflow-clipvault-cache-v1 opened for ClipVault clips. Importing FFlow's own
cache code costs 4-7 s and 33 MB per fresh process, more than the download itself (~0.25 s), so this module shares
FFlow's cache with the standard library only, in FFlow's own layout and rules (src/cache/source_cache.py):
  <cache>/<sha256(url)>.meta.json  +  <cache>/<sha256(url)><suffix>,  flock on <cache>/locks/<sha256(url)>.lock
  an entry is valid for 1 h after its last access; a hit needs ETag/Last-Modified (and size) equal to a fresh HEAD.
A miss downloads into the cache under the same lock FFlow uses, so FFlow's workers and later scene requests reuse it,
and parallel requests for one clip share one download. Only ClipVault /api/download/<id> URLs; any cache trouble falls
back to the plain download. Off with the FFlow switch: /data/runtime/fflow-clipvault-cache-off.
"""
import fcntl
import hashlib
import json
import os
import re
import shutil
import time
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

CACHE_DIR = Path(os.environ.get('VF_FFLOW_SOURCE_CACHE_DIR', '/data/engines/fflow/cache/sources'))
OFF_FILE = Path('/data/runtime/fflow-clipvault-cache-off')
HOST_HINT = 'clipvault'
TTL = timedelta(hours=1)
DOWNLOAD_PATH = re.compile(r'^/api/download/[A-Za-z0-9._-]+/?$')
BLOCK = 256 * 1024


class SourceCap(ValueError):
    pass


class Budget(TimeoutError):
    pass


def admitted(url):
    if OFF_FILE.exists():
        return False
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return (parsed.scheme in ('http', 'https') and HOST_HINT in (parsed.hostname or '').lower()
            and bool(DOWNLOAD_PATH.match(parsed.path or '')))


def _check(deadline):
    if time.monotonic() > deadline - 15:
        raise Budget('Home scene budget')


def _stream(source, target, cap, deadline):
    """Copy a readable stream into target; return (sha256, size). Same limits as the old inline download."""
    digest, size = hashlib.sha256(), 0
    while True:
        _check(deadline)
        block = source.read(BLOCK)
        if not block:
            return digest.hexdigest(), size
        size += len(block)
        if size > cap:
            raise SourceCap('Source cap')
        target.write(block)
        digest.update(block)


def _download(url, path, cap, deadline):
    with urllib.request.urlopen(url, timeout=20) as response, open(path, 'wb') as stream:
        digest, size = _stream(response, stream, cap, deadline)
        return digest, size, getattr(response, 'headers', None) or {}


def _head(url, timeout):
    with urllib.request.urlopen(urllib.request.Request(url, method='HEAD'), timeout=timeout) as response:
        h = response.headers
        length = h.get('Content-Length')
        return {'etag': h.get('ETag'), 'last_modified': h.get('Last-Modified'),
                'size': int(length) if length and length.isdigit() else None,
                'content_type': h.get('Content-Type'), 'disposition': h.get('Content-Disposition') or ''}


def _now():
    return datetime.now(timezone.utc)


def _valid(meta, current):
    """FFlow's SourceCacheMetadata.is_expired + matches(require_validator=True)."""
    try:
        seen = datetime.fromisoformat(str(meta.get('last_accessed_at') or meta['cached_at']))
    except (KeyError, ValueError):
        return False
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    if _now() - seen > TTL:
        return False
    if current['size'] is not None and meta.get('size') != current['size']:
        return False
    if current['etag'] and meta.get('etag'):
        return meta['etag'] == current['etag']
    if current['last_modified'] and meta.get('last_modified'):
        return meta['last_modified'] == current['last_modified']
    return False


def _write_json(path, data):
    temp = path.with_name(f'.{path.name}.{uuid.uuid4().hex}.tmp')
    temp.write_text(json.dumps(data, indent=2))
    os.replace(temp, path)


def _original_name(disposition, content_type, key):
    match = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)"?', disposition or '')
    name = Path(match.group(1)).name if match else ''
    name = re.sub(r'[^A-Za-z0-9._-]+', '_', name).strip('._')[:120]
    if not Path(name).suffix:
        name = (name or key[:12]) + ('.mp4' if (content_type or '').startswith('video/mp4') else '.bin')
    return name


def _lock(handle, deadline):
    while True:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            _check(deadline)
            time.sleep(0.1)


def _cached(url, dest, cap, deadline, stats):
    key = hashlib.sha256(url.encode()).hexdigest()
    meta_path = CACHE_DIR / f'{key}.meta.json'
    remaining = deadline - time.monotonic() - 15
    if remaining < 5:
        raise Budget('Home scene budget')
    current = _head(url, min(20.0, remaining))
    if not (current['etag'] or current['last_modified']):
        raise RuntimeError('no validator')
    (CACHE_DIR / 'locks').mkdir(parents=True, exist_ok=True)
    with open(CACHE_DIR / 'locks' / f'{key}.lock', 'a+') as lock:
        _lock(lock, deadline)
        try:
            meta = json.loads(meta_path.read_text()) if meta_path.exists() else None
        except (OSError, ValueError):
            meta = None
        data = CACHE_DIR / str(meta.get('cache_filename', '')) if meta else None
        if meta and _valid(meta, current) and data.is_file() and data.stat().st_size == meta.get('size'):
            meta['last_accessed_at'] = _now().isoformat()
            _write_json(meta_path, meta)
            with open(data, 'rb') as source, open(dest, 'wb') as target:
                digest, size = _stream(source, target, cap, deadline)
            stats['sourceCache'] = 'hit'
            return digest, size
        temp = CACHE_DIR / f'.{key}.{uuid.uuid4().hex}.tmp'
        try:
            digest, size, headers = _download(url, temp, cap, deadline)
            if current['size'] is not None and size != current['size']:
                raise IOError(f'size mismatch {size} != {current["size"]}')
            content_type = headers.get('Content-Type') or current['content_type']
            original = _original_name(headers.get('Content-Disposition') or current['disposition'], content_type, key)
            cache_filename = key + (Path(original).suffix or '.bin')
            os.replace(temp, CACHE_DIR / cache_filename)
        finally:
            temp.unlink(missing_ok=True)
        now = _now().isoformat()
        _write_json(meta_path, {
            'source_url': url, 'cache_filename': cache_filename, 'original_filename': original, 'size': size,
            'content_type': content_type, 'etag': headers.get('ETag') or current['etag'],
            'last_modified': headers.get('Last-Modified') or current['last_modified'],
            'cached_at': now, 'last_accessed_at': now})
        shutil.copyfile(CACHE_DIR / cache_filename, dest)
        stats['sourceCache'] = 'miss'
        return digest, size


def fetch(url, dest, *, cap, deadline, stats=None):
    """Write the clip at url to dest; return (sha256 hex, size). Raises SourceCap / Budget like the old inline loop."""
    stats = stats if stats is not None else {}
    if admitted(url):
        try:
            return _cached(url, Path(dest), cap, deadline, stats)
        except (SourceCap, Budget):
            raise
        except Exception as exc:  # cache trouble: the plain download below, exactly as before
            stats['sourceCacheError'] = str(exc)[:160]
    stats.setdefault('sourceCache', 'off')
    digest, size, _ = _download(url, dest, cap, deadline)
    return digest, size
