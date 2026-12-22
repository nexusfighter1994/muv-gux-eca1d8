"""graphics-prores-q4.py (2026-12-21, owner: "können wir ffmpeg verschnellern ... an den essentials drehen").
hyperframes writes transparent animations with prores_ks and no rate setting; the encoder then searches the quantizer for
every slice: ~30 cpu-s for 3 s of film. A fixed fine quantizer (-qscale:v 4) needs ~5. Measured on two real overlays
(72 frames 1080p): 32.1/29.0 -> 5.1/4.5 cpu-s, alpha identical (lossless), picture as seen SSIM 0.99999 -> 0.99998, size -17 %.
Same encoder, profile (4444), pixel format. Changes the two argument lines in the release's hyperframes cli.js and its pin in
release.json. usage: python graphics-prores-q4.py on|off|status [release folder]"""
import hashlib, json, os, sys
from pathlib import Path

OLD = 'args.push("-c:v", "prores_ks", "-profile:v", preset2, "-vendor", "apl0");'
NEW = 'args.push("-c:v", "prores_ks", "-profile:v", preset2, "-vendor", "apl0", "-qscale:v", "4");'
HERE = Path(__file__).resolve().parent


def main():
    mode = sys.argv[1]
    base = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(json.loads((HERE / 'runtime/graphics-release.json').read_text(encoding='utf-8-sig'))['root'])
    cli, release = base / 'motion-offload/runtime/node_modules/hyperframes/dist/cli.js', base / 'release.json'
    text = cli.read_bytes().decode('utf-8'); counts = text.count(OLD), text.count(NEW)
    if mode == 'status': print('stock lines %d, q4 lines %d' % counts); return
    a, b = (OLD, NEW) if mode == 'on' else (NEW, OLD)
    if text.count(a) != 2 or text.count(b): raise SystemExit('unexpected state: stock %d, q4 %d' % counts)
    pins = json.loads(release.read_text(encoding='utf-8'))
    key = next(k for k in pins['files'] if k.replace('\\', '/').endswith('motion-offload/runtime/node_modules/hyperframes/dist/cli.js'))
    if hashlib.sha256(cli.read_bytes()).hexdigest() != pins['files'][key]: raise SystemExit('cli.js does not match its pin')
    data = text.replace(a, b).encode('utf-8'); pins['files'][key] = hashlib.sha256(data).hexdigest()
    for path, content in ((cli, data), (release, json.dumps(pins).encode('utf-8'))):
        backup = path.with_name(path.name + '.before-prores-q4-20261221')
        if not backup.exists(): backup.write_bytes(path.read_bytes())
        temp = path.with_name(path.name + '.next'); temp.write_bytes(content); os.replace(temp, path)
    print(mode, 'done')


main()
