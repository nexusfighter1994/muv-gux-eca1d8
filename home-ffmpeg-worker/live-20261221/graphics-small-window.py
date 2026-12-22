"""graphics-small-window.py (2026-12-22): the headless window of the animation renders is 200x200 instead of 1920x1080. Same patch and
reasons as vf-custom/hyperframes-small-window-install.py (every pixel identical, drawing process -30 to -50 % CPU).
usage: python graphics-small-window.py on|off|status [release folder]"""
import hashlib, json, os, sys
from pathlib import Path

OLD = '    `--window-size=${options.width},${options.height}`,\n    // Prevent Chrome from throttling background tabs'
NEW = '    options.captureMode === "screenshot" ? "--window-size=200,200" /* vf-custom:hyperframes-small-window-v1 */ : `--window-size=${options.width},${options.height}`,\n    // Prevent Chrome from throttling background tabs'
HERE = Path(__file__).resolve().parent


def main():
    mode = sys.argv[1]
    base = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])
    cli, release = base / 'motion-offload/runtime/node_modules/hyperframes/dist/cli.js', base / 'release.json'
    text = cli.read_bytes().decode('utf-8'); counts = text.count(OLD), text.count(NEW)
    if mode == 'status': print('stock %d, small %d' % counts); return
    a, b = (OLD, NEW) if mode == 'on' else (NEW, OLD)
    if text.count(a) != 1 or text.count(b): raise SystemExit('unexpected state: stock %d, small %d' % counts)
    pins = json.loads(release.read_text(encoding='utf-8'))
    key = next(k for k in pins['files'] if k.replace('\\', '/').endswith('motion-offload/runtime/node_modules/hyperframes/dist/cli.js'))
    if hashlib.sha256(cli.read_bytes()).hexdigest() != pins['files'][key]: raise SystemExit('cli.js does not match its pin')
    data = text.replace(a, b).encode('utf-8'); pins['files'][key] = hashlib.sha256(data).hexdigest()
    for path, content in ((cli, data), (release, json.dumps(pins).encode('utf-8'))):
        backup = path.with_name(path.name + '.before-small-window-20261222')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        temp = path.with_name(path.name + '.next'); temp.write_bytes(content); os.replace(temp, path)
    print(mode, 'done')


main()
