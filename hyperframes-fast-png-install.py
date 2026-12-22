"""Fast, still lossless PNG capture for transparent animations on the server (2026-12-21, owner: "maximale segmente pro minute").
hyperframes renders with software GL here, so it takes every frame with Page.captureScreenshot and asks for the slow zlib level
("optimizeForSpeed crushes alpha"). With this Chrome both ways give the same pixels (tests/hyperframes-fast-png.mjs, 0
differences), the fast one takes about half the time. usage: python hyperframes-fast-png-install.py [cli.js] [--undo]"""
import sys
from pathlib import Path

CLI = '/app/node_modules/hyperframes/dist/cli.js'
OLD = '    captureBeyondViewport: options.captureBeyondViewport ?? false,\n    optimizeForSpeed: !isPng,\n'
NEW = '    captureBeyondViewport: options.captureBeyondViewport ?? false,\n    optimizeForSpeed: true, /* vf-custom:hyperframes-fast-png-v1 */\n'


def patch(text, undo=False):
    a, b = (NEW, OLD) if undo else (OLD, NEW)
    if text.count(b) == 1 and a not in text:
        return text
    if text.count(a) != 1 or b in text:
        raise RuntimeError('hyperframes capture code changed')
    return text.replace(a, b)


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--undo']
    path = Path(args[0] if args else CLI)
    old = path.read_text(encoding='utf-8'); new = patch(old, '--undo' in sys.argv)
    if new != old:
        temp = path.with_name(path.name + '.next'); temp.write_text(new, encoding='utf-8'); temp.chmod(path.stat().st_mode); temp.replace(path)
    print('changed' if new != old else 'unchanged')
