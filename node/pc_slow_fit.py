"""Use the existing authenticated blob lane, never run a local encode here."""
import asyncio
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import signal
import sys

sys.path.insert(0, '/app/engines/fflow/src/core')


async def send(name, path, digest, factor, duration):
    import pc_ffmpeg_hook as hook
    from pc_node_normalize_cli import _path
    root = Path(os.environ.get('DATA_DIR', '/data'))/'projects'
    if not root.is_absolute() or root.is_symlink() or not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError()
    src = _path(name, root.resolve(strict=True), source=True)
    dst = _path(path, root.resolve(strict=True))
    if (not re.search(r'\.source-[0-9]+\.mp4$', src.name) or dst.parent.parent != src.parent
            or not re.fullmatch(r'\.vf-slow-[A-Za-z0-9]{6}', dst.parent.name)
            or dst.name != 'render.mp4' or dst.exists()
            or not re.fullmatch(r'1\.\d{4}', factor) or not 1 < float(factor) <= 1.7
            or not re.fullmatch(r'\d{1,2}\.\d{3}', duration) or not .1 <= float(duration) <= 60):
        raise ValueError()
    if not 0 < src.stat().st_size <= min(hook.MAX_TRANSFER, 16*1024**2):
        return 'size'
    with src.open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != digest:
            return 'changed'
    cancel = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, cancel.set)
    args = ['ffmpeg','-y','-threads','1','-filter_threads','1','-i',str(src),'-vf',
            'setpts='+factor+'*PTS','-fps_mode','cfr','-an','-t',duration,
            '-c:v','libx264','-preset','veryfast','-crf','16','-pix_fmt','yuv420p',
            '-threads','1',str(dst)]
    result = await hook.try_offload(args, roots=[root], timeout=85, cancellation_event=cancel,
                                    expected_duration=float(duration))
    return 'done' if result and result[0]==0 and dst.is_file() else 'declined'


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)
    try:
        state = asyncio.run(send(*sys.argv[1:]))
    except Exception as e:
        state = type(e).__name__
    print(json.dumps({'state':state}))
