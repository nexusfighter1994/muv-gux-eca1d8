"""camera-fast-install.py on|off|status [release folder] (2026-12-21): puts native-camera/camera_fast.py into the frozen graphics
release and lets camera_worker.py use it; updates the pins (native-camera/runtime.json, the two short lists, release.json).
Quick stop without this script: create native-camera/camera-fast.off."""
import hashlib, json, os, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent.parent / 'vf-custom/home-graphics-worker/native-camera/camera_fast.py'
OLD = ("    from camera_native import CameraPath, CameraPathRenderer, decode_still, cv2, np\n", "    renderer = CameraPathRenderer(image, CameraPath.model_validate(render['camera_path']), 1920, 1080, frames)\n")
NEW = ("    from camera_native import CameraPath, decode_still, cv2, np\n    from camera_fast import make_renderer  # camera-fast-v1\n", "    renderer = make_renderer(image, CameraPath.model_validate(render['camera_path']), 1920, 1080, frames)\n")


def main():
    mode = sys.argv[1]
    base = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])
    folder = base / 'native-camera'; worker, fast = folder / 'camera_worker.py', folder / 'camera_fast.py'
    raw = worker.read_bytes(); crlf = b'\r\n' in raw; text = raw.decode('utf-8').replace('\r\n', '\n')
    if mode == 'status': print('fast' if NEW[1] in text else 'original', '| stop file', (folder / 'camera-fast.off').exists()); return
    a, b = (OLD, NEW) if mode == 'on' else (NEW, OLD)
    if any(text.count(x) != 1 for x in a): raise SystemExit('unexpected camera_worker.py')
    for x, y in zip(a, b): text = text.replace(x, y)
    data = (text.replace('\n', '\r\n') if crlf else text).encode('utf-8'); sha = lambda d: hashlib.sha256(d).hexdigest()
    if mode == 'on': fast.write_bytes(SOURCE.read_bytes())
    changes = {'camera_worker.py': sha(data), 'camera_fast.py': sha(fast.read_bytes()) if mode == 'on' else None}
    files = {worker: data}
    for name in ('native-camera/runtime.json', 'motion-offload/runtime.json', 'map-offload/runtime.json', 'release.json'):
        path = base / name; config = json.loads(path.read_text(encoding='utf-8')); pins = config['files']
        key = next((k for k in pins if k.replace('\\', '/').endswith('/native-camera/camera_worker.py')), None)
        if key is None: continue
        for file, value in changes.items():
            k = key[:-len('camera_worker.py')] + file
            if value: pins[k] = value
            else: pins.pop(k, None)
        files[path] = json.dumps(config).encode('utf-8')
    for path, content in files.items():
        backup = path.with_name(path.name + '.before-camera-fast-20261221')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        path.with_name(path.name + '.next').write_bytes(content)
    for path in files: os.replace(path.with_name(path.name + '.next'), path)   # all pins within a few ms
    print(mode, 'done,', len(files), 'files')


main()
