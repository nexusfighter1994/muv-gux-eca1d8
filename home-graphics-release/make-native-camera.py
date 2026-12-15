"""Builds native-camera/scenes_native.py and camera_native.py of a graphics release from YOUR OWN FFlow sources.

Both files are FFlow code, so they are not in git. They come from your VidForge container:
  /app/engines/fflow/src/core/scenes.py       -> extract_scenes (pinned sha256 4b047b17...) + lean scene patch
  /app/engines/fflow/src/core/camera_path.py  -> extract_native (pinned sha256 260174a4..., only the still-camera math)
With our sources the result is byte-identical to our live Home release (tested 2026-12-15). Another FFlow version is
refused by the pins; requalify (compare shots on real clips) before you widen them.

usage: python make-native-camera.py <scenes.py> <camera_path.py> <release>/native-camera
"""
import importlib.util
import sys
from pathlib import Path

repo = Path(__file__).resolve().parent.parent


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, repo / rel)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


if __name__ == '__main__':
    scenes_src, camera_src, out = (Path(a) for a in sys.argv[1:4])
    extract_scenes = load('extract_scenes', 'home-graphics-worker/native-camera/extract_scenes.py')
    lean = load('lean_scenes_patch', 'pod-fflow/lean_scenes_patch.py')
    extract_native = load('extract_native', 'home-graphics-worker/native-camera/extract_native.py')
    text = extract_scenes.extract(scenes_src.read_bytes()).decode('utf-8')
    patched, why = lean.patch(text)
    if patched is None:
        raise SystemExit('lean scene patch: ' + why)
    # scenes_native.py keeps LF; camera_native.py is written in text mode like extract_native.py's own CLI
    (out / 'scenes_native.py').write_bytes(patched.encode('utf-8'))
    (out / 'camera_native.py').write_text(extract_native.extract(camera_src.read_text(encoding='utf-8')), encoding='utf-8')
    print('native camera files written')
