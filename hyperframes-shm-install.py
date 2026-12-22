"""Hyperframes' render browser keeps its frame buffers in RAM instead of on the disk (2026-12-22, night round "maximale segmente pro minute").
Same trap as Remotion (remotion-shm-install.py): Chrome runs with --disable-dev-shm-usage, so every frame buffer is a file under
TMPDIR=/data/tmp. With 12-17 animations at once the disk stood at its limit (40 MB/s, 86 ms per write, fsync p50 781 ms) and synchronous
file and database calls stopped the API for up to 13.7 s. The browser of a render now gets TMPDIR=/dev/shm when that is a tmpfs of at
least 1 GB with 768 MB free; otherwise nothing changes. Its profile, the frames and the output stay where they were.
The same for the browser of `hyperframes validate` (77-105 MB per check) when hyperframes-validate-exit-install.py is in.
Read at every render, no restart. Off: file /data/runtime/vf-hyperframes-shm.off.
usage: python hyperframes-shm-install.py [cli.js] [--undo]"""
import sys
from pathlib import Path

CLI = '/app/node_modules/hyperframes/dist/cli.js'
MARK = 'vf-custom:hyperframes-shm-v1'
OLD = 'protocolTimeout: fingerprint.protocolTimeoutMs\n'
ENV = ('(() => { /* ' + MARK + ' */ try { const fs = process.getBuiltinModule("node:fs"); const s = fs.statfsSync("/dev/shm"); '
       'if (s.type === 0x01021994 && s.blocks * s.bsize >= 1e9 && s.bavail * s.bsize >= 768e6 && !fs.existsSync("/data/runtime/vf-hyperframes-shm.off")) '
       'return { ...process.env, TMPDIR: "/dev/shm" }; } catch { /* as before */ } return process.env; })()')
NEW = 'protocolTimeout: fingerprint.protocolTimeoutMs, env: ' + ENV + '\n'
CHECK_OLD = 'vfBrowser = await puppeteer.default.launch({\n'
CHECK_NEW = 'vfBrowser = await puppeteer.default.launch({ env: ' + ENV + ',\n'


def check(text, undo=False):
    a, b = (CHECK_NEW, CHECK_OLD) if undo else (CHECK_OLD, CHECK_NEW)
    return text.replace(a, b) if text.count(a) == 1 else text


def patch(text, undo=False):
    text = check(text, undo)
    if (NEW in text) != undo:
        return text
    a, b = (NEW, OLD) if undo else (OLD, NEW)
    if text.count(a) != 2:
        raise RuntimeError('Hyperframes render browser start changed: %d places' % text.count(a))
    for at in (text.index(a), text.rindex(a)):
        if 'ppt.launch({' not in text[max(0, at - 420):at]:
            raise RuntimeError('Hyperframes render browser start changed')
    return text.replace(a, b)


if __name__ == '__main__':
    args = [x for x in sys.argv[1:] if x != '--undo']
    path = Path(args[0] if args else CLI)
    old = path.read_text(encoding='utf-8'); new = patch(old, '--undo' in sys.argv)
    if new != old:
        temp = path.with_name(path.name + '.next'); temp.write_text(new, encoding='utf-8', newline=''); temp.chmod(path.stat().st_mode); temp.replace(path)
    print('hyperframes-shm', 'changed' if new != old else 'unchanged')
