"""The unseen browser window of animation renders gets small (2026-12-21/22, owner: "maximale segmente pro minute").
Every captured frame was drawn 2-3 times: once or twice for the headless window nobody sees, once for the screenshot. The page size
comes from page.setViewport, not from the window, so a 200x200 window clips the unseen drawings away. Measured with
tests/hyperframes-small-window.mjs on real projects: every pixel identical, CPU of the browser's drawing process -30 to -50 %.
Only for captureMode "screenshot" (software GL); begin-frame capture reads the window itself and keeps the full size.
1x1 hangs (no drawable area). usage: python hyperframes-small-window-install.py [cli.js] [--undo]"""
import sys
from pathlib import Path

CLI = '/app/node_modules/hyperframes/dist/cli.js'
OLD = '    `--window-size=${options.width},${options.height}`,\n    // Prevent Chrome from throttling background tabs'
NEW = '    options.captureMode === "screenshot" ? "--window-size=200,200" /* vf-custom:hyperframes-small-window-v1 */ : `--window-size=${options.width},${options.height}`,\n    // Prevent Chrome from throttling background tabs'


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
