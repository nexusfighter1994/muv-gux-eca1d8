"""graphics-fast-png.py (2026-12-21): Chrome saves the frames of transparent animations as PNG. hyperframes asks for the slow
zlib level because "optimizeForSpeed crushes alpha". Not true for the pinned Home Chrome: test_fast_png.mjs compares both ways
pixel by pixel (three pages, up to 2 million half-transparent pixels: 0 differences) and takes 146 -> 83, 460 -> 203, 85 -> 66 ms
per frame. PNG stays lossless, only the temporary file is larger. Run test_fast_png.mjs again after a Chrome change.
usage: python graphics-fast-png.py on|off|status [release folder]"""
import hashlib, json, os, sys
from pathlib import Path

OLD = '    captureBeyondViewport: options.captureBeyondViewport ?? false,\n    optimizeForSpeed: !isPng,\n'
NEW = '    captureBeyondViewport: options.captureBeyondViewport ?? false,\n    optimizeForSpeed: true,\n'
HERE = Path(__file__).resolve().parent


def main():
    mode = sys.argv[1]
    base = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])
    cli, release = base / 'motion-offload/runtime/node_modules/hyperframes/dist/cli.js', base / 'release.json'
    text = cli.read_bytes().decode('utf-8'); counts = text.count(OLD), text.count(NEW)
    if mode == 'status': print('stock %d, fast %d' % counts); return
    a, b = (OLD, NEW) if mode == 'on' else (NEW, OLD)
    if text.count(a) != 1 or text.count(b): raise SystemExit('unexpected state: stock %d, fast %d' % counts)
    pins = json.loads(release.read_text(encoding='utf-8'))
    key = next(k for k in pins['files'] if k.replace('\\', '/').endswith('motion-offload/runtime/node_modules/hyperframes/dist/cli.js'))
    if hashlib.sha256(cli.read_bytes()).hexdigest() != pins['files'][key]: raise SystemExit('cli.js does not match its pin')
    data = text.replace(a, b).encode('utf-8'); pins['files'][key] = hashlib.sha256(data).hexdigest()
    for path, content in ((cli, data), (release, json.dumps(pins).encode('utf-8'))):
        backup = path.with_name(path.name + '.before-fast-png-20261221')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        temp = path.with_name(path.name + '.next'); temp.write_bytes(content); os.replace(temp, path)
    print(mode, 'done')


main()
