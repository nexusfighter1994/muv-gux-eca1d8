"""Short-lived server client. No remote command lines, only a content digest."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error


def send(name, digest):
    import pc_ffmpeg_hook as hook
    from pc_node_normalize_cli import _path
    if not hook.mod_enabled('homeFfmpeg') or hook.runtime_settings().get('enabled') is not True:
        return {'state': 'disabled'}
    root = Path(os.environ.get('DATA_DIR', '/data')) / 'projects'
    if not root.is_absolute() or root.is_symlink() or not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError()
    path = _path(name, root.resolve(strict=True), source=True)
    if not re.search(r'\.(?:source|ready)-[0-9]+\.mp4$', path.name):
        raise ValueError()
    size = path.stat().st_size
    if not 0 < size <= min(16 * 1024**2, hook.MAX_TRANSFER):
        return {'state': 'size'}
    hook.check_render_sizes([size], hook.read_transfer_limits())
    url = os.environ.get('VF_PC_BOOST_FFMPEG_URL', 'http://10.0.3.1:18191')
    token = Path(os.environ.get('VF_PC_BOOST_TOKEN_FILE', '/data/runtime/pc-boost-token')).read_text().strip()
    # 2026-12-21: 9 -> 20 s. 'busy' sent 2,752 checks to the server's 6 recovery places, where they waited longer.
    deadline = time.monotonic()+20
    while True:
        health = hook.http_request(url, token, 'GET', '/health', timeout=5)
        if (health.get('blackLeadVersion') != 1 or not health.get('ready') or
                not health.get('config', {}).get('enabled') or
                not hook.worker_allows_render([size], health.get('transferLimits'))):
            return {'state': 'unavailable'}
        # shortCpuFree: Home keeps a few places for short jobs while animations hold the normal ones (short-slots-v1)
        if (health['cpuBusy'] < health['cpuCapacity'] or health.get('shortCpuFree') is True) and health['blackLeadBusy'] < health.get('blackLeadMax', 5):
            break
        if time.monotonic() >= deadline:
            return {'state': 'busy'}
        time.sleep(1)
    with path.open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != digest:
            return {'state': 'changed'}
    ref = {'size': size, 'sha256': digest}
    hook.upload_with_lane(url, token, {'clip': ref}, {'clip': path})
    for i in range(4):
        result = hook.http_request(url, token, 'POST', '/black-lead', ref, timeout=34)
        if result.get('state') != 'unavailable' or i == 3:
            return result
        # Only this explicit answer proves the worker declined before acquiring a slot.
        time.sleep(2)


if __name__ == '__main__':
    try:
        result = send(*sys.argv[1:])
    except urllib.error.HTTPError as ex:
        result = {'state': 'http' + str(ex.code)}
    except Exception as ex:
        result = {'state': type(ex).__name__}
    print(json.dumps(result, separators=(',', ':')))
