"""Remotion's browser keeps its shared memory in RAM instead of on the disk (2026-12-22, night round "maximale segmente pro minute").
Remotion starts Chrome with --disable-dev-shm-usage, so every frame buffer lived in a file under TMPDIR=/data/tmp: 14 browsers wrote
~118 MB/s to the server's disk, fsync p90 258 ms, and synchronous file and database calls of the API waited up to 7-12 s.
Now that browser gets TMPDIR=/dev/shm when /dev/shm is a tmpfs of at least 1 GB with 256 MB free (Docker's default is 64 MB: then nothing
changes). The host cron vf-shm-size keeps /dev/shm at 3 GB (server-ops/vf-shm-size.sh). Only the browser process: frames, profile and
output stay where they were. Read at every render, no restart. Off: file /data/runtime/vf-remotion-shm.off.
usage: python remotion-shm-install.py [renderer folder] [--undo]"""
import sys
from pathlib import Path

ROOT = '/app/render/remotion-engine/remotion/node_modules/@remotion/renderer'
MARK = 'vf-custom:remotion-shm-v1'
SPAWN = 'childProcess.spawn(launch.executablePath, launch.args, {'
OLD = 'env: process.env,'
NEW = ('env: (() => { /* ' + MARK + ' */ try { const fs = process.getBuiltinModule("node:fs"); const s = fs.statfsSync("/dev/shm"); '
       'if (s.type === 0x01021994 && s.blocks * s.bsize >= 1e9 && s.bavail * s.bsize >= 256e6 && !fs.existsSync("/data/runtime/vf-remotion-shm.off")) '
       'return { ...process.env, TMPDIR: "/dev/shm" }; } catch { /* as before */ } return process.env; })(),')


def patch(text, undo=False):
    a, b = (NEW, OLD) if undo else (OLD, NEW)
    if text.count(SPAWN) != 1:
        raise RuntimeError('Remotion browser start changed')
    at = text.index(SPAWN); head, part, rest = text[:at], text[at:at + 1400], text[at + 1400:]
    if (MARK in text) != undo:
        return text
    if part.count(a) != 1:
        raise RuntimeError('Remotion browser environment changed')
    return head + part.replace(a, b) + rest


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--undo']
    for name in ('dist/esm/index.mjs', 'dist/browser/BrowserRunner.js'):
        path = Path(args[0] if args else ROOT) / name
        old = path.read_text(encoding='utf-8'); new = patch(old, '--undo' in sys.argv)
        if new != old:
            temp = path.with_name(path.name + '.next'); temp.write_text(new, encoding='utf-8'); temp.chmod(path.stat().st_mode); temp.replace(path)
        print(name, 'changed' if new != old else 'unchanged')
