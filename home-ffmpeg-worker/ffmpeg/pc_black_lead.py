"""One fixed read-only analysis on a previously verified Home blob."""
import hashlib
import re
import subprocess

MAX_BYTES = 16 * 1024 * 1024
MAX_ACTIVE = 5
LINE = re.compile(rb'^\[(?:Parsed_)?blackdetect(?:_\d+)? @ [a-fA-F0-9x]+\]\s+black_start:(-?[\d.]+) black_end:([\d.]+) black_duration:[\d.]+\s*$')


def decode(exe, path):
    p = subprocess.run([exe, '-nostdin', '-hide_banner', '-loglevel', 'info',
                        '-nostats', '-xerror', '-threads', '1', '-filter_threads', '1',
                        '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
                        '-i', str(path), '-an', '-vf', 'blackdetect=d=0.08:pix_th=0.1',
                        '-progress', 'pipe:1', '-f', 'null', '-'],
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    frames = re.findall(rb'(?m)^frame=(\d+)\s*$', p.stdout)
    if (p.returncode or not frames or int(frames[-1]) <= 0 or
            not p.stdout.rstrip().endswith(b'progress=end') or
            b'Error while decoding' in p.stderr or b'corrupt' in p.stderr.lower()):
        raise ValueError('incomplete decode')
    runs = []
    for line in p.stderr.splitlines():
        if b'black_start' not in line and b'black_end' not in line:
            continue
        m = LINE.fullmatch(line)
        if not m or len(runs) >= 128:
            raise ValueError('uncertain blackdetect output')
        runs.append([v.decode('ascii') for v in m.groups()])
    return int(frames[-1]), runs


def analyze(worker, data):
    from pc_transfer_limits import check_render_sizes
    if (not isinstance(data, dict) or set(data) != {'sha256', 'size'} or
            type(data['size']) is not int or not 0 < data['size'] <= MAX_BYTES):
        raise ValueError('invalid input')
    path = worker.blob_path(data['sha256'])
    check_render_sizes([data['size']], worker.transfer_limits.get())
    with worker.lock:
        if (not worker.ready or not worker.config['enabled'] or
                worker.busy['cpu'] >= worker.config['cpuWorkers'] or
                worker.black_busy >= MAX_ACTIVE):
            return {'state': 'unavailable'}
        worker.busy['cpu'] += 1
        worker.black_busy += 1
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size != data['size']:
            return {'state': 'missing'}
        with path.open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != data['sha256']:
                return {'state': 'mismatch'}
        frames, runs = decode(worker.ffmpeg, path)
        with worker.lock:
            worker.black_done += 1
        return {'state': 'done', 'version': 1, 'sha256': data['sha256'],
                'frames': frames, 'runs': runs}
    except (OSError, ValueError, subprocess.SubprocessError):
        with worker.lock:
            worker.black_failed += 1
        return {'state': 'inconclusive'}
    finally:
        with worker.lock:
            worker.busy['cpu'] -= 1
            worker.black_busy -= 1
