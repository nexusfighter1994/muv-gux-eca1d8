"""graphics-validate-exit.py (2026-12-22): the Home copy of `hyperframes validate` also closes its browser when a page does not load and
waits 60 s instead of 10 s for it. Patch and reasons: vf-custom/hyperframes-validate-exit-install.py. Read at every check, no restart.
usage: python graphics-validate-exit.py on|off|status [release folder]"""
import hashlib, json, os, runpy, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = runpy.run_path(os.environ.get('VF_VALIDATE_EXIT_PATCH', r'E:\VidForgeHomeBoost\vf-custom\hyperframes-validate-exit-install.py'))


def main():
    mode = sys.argv[1]
    base = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])
    cli, release = base / 'motion-offload/runtime/node_modules/hyperframes/dist/cli.js', base / 'release.json'
    text = cli.read_bytes().decode('utf-8')
    if mode == 'status': print('on' if TOOL['MARK'] in text else 'off'); return
    pins = json.loads(release.read_text(encoding='utf-8'))
    key = next(k for k in pins['files'] if k.replace('\\', '/').endswith('motion-offload/runtime/node_modules/hyperframes/dist/cli.js'))
    if hashlib.sha256(cli.read_bytes()).hexdigest() != pins['files'][key]: raise SystemExit('cli.js does not match its pin')
    new = TOOL['patch'](text, mode == 'off')
    if new == text: print('unchanged'); return
    data = new.encode('utf-8'); pins['files'][key] = hashlib.sha256(data).hexdigest()
    for path, content in ((cli, data), (release, json.dumps(pins).encode('utf-8'))):
        backup = path.with_name(path.name + '.before-validate-exit-20261222')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        temp = path.with_name(path.name + '.next'); temp.write_bytes(content); os.replace(temp, path)
    print(mode, 'done')


main()
