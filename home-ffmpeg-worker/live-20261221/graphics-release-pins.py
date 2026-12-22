"""graphics-release-pins.py (2026-12-21, owner: "irgendwo muss noch speed bzw effizienz rauszuholen sein").
Every Home graphics job (scene detection, camera clip, animation) hashed all 7,655 files (1 GB) of the frozen release
before it started: 5 cpu-s and 4.5-6 s of a CPU slot per job, more than many scene detections need themselves.
short:  runtime.json of motion-offload and map-offload keep the pins a job really depends on (our own code, the five
        required tools); node_modules, chrome.dll & co. stay pinned in release.json, which nothing reads per job.
full:   puts the complete list back.   verify: checks every file against release.json (start.ps1 runs it once per worker
        start in the background; result in runtime/graphics-verify.json).
usage: python graphics-release-pins.py short|full|verify [release folder]"""
import hashlib, json, os, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MAX = 12_000_000


def root(arg):
    return Path(arg) if arg else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])


def keep(path, config, base):
    rel = path.replace('\\', '/').split(base.name + '/', 1)[1]
    if path in {config.get(k) for k in ('renderModule', 'cli', 'browser', 'ffmpeg', 'ffprobe')}:
        return True
    if 'node_modules/' in rel or rel.startswith('browser/') or rel == 'bin/node.exe' or '/mapdata/' in rel:
        return False
    return os.path.getsize(path) <= MAX


def write(path, data):
    temp = path.with_suffix('.json.next')
    temp.write_text(json.dumps(data), encoding='utf-8')
    os.replace(temp, path)


def main():
    mode, base = sys.argv[1], root(sys.argv[2] if len(sys.argv) > 2 else None)
    full = json.loads((base / 'release.json').read_text(encoding='utf-8'))['files']
    if mode == 'verify':
        t = time.time()
        bad = [f for f, h in full.items() if not os.path.isfile(f) or hashlib.sha256(Path(f).read_bytes()).hexdigest() != h]
        result = {'at': time.strftime('%Y-%m-%dT%H:%M:%S'), 'files': len(full), 'bad': bad[:20], 'ok': not bad, 'seconds': round(time.time() - t, 1)}
        write(HERE / 'runtime/graphics-verify.json', result)
        print(result); return 0 if not bad else 1
    motion = json.loads((base / 'motion-offload/runtime.json').read_text(encoding='utf-8'))
    for name in ('motion-offload/runtime.json', 'map-offload/runtime.json'):
        path = base / name
        config = json.loads(path.read_text(encoding='utf-8'))
        config['files'] = dict(full) if mode == 'full' else {f: h for f, h in full.items() if keep(f, motion, base)}
        for k in ('renderModule', 'cli', 'browser', 'ffmpeg', 'ffprobe'):
            if k in config and config[k] not in config['files']: raise SystemExit('required pin missing: ' + k)
        backup = path.with_name(path.name + '.before-short-pins-20261221')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        write(path, config)
        print(name, len(config['files']), 'pins, %.1f MB' % (sum(os.path.getsize(f) for f in config['files']) / 1e6))


if __name__ == '__main__':
    sys.exit(main())
