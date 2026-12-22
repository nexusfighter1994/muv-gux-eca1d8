"""Segments-per-minute display (2026-12-21, owner: "Ja bau ein"): adds ui/vf-segment-rate.js to index.html and links
/vf-segments.json in the public folder to the runtime file the host cron vf-segment-rate.py writes (server-ops/cron.d).
The script itself is copied with the other ui files. usage by hand: python segment-rate-install.py <public dir>"""
import os
import re
import sys
from pathlib import Path

TAG = '    <script type="module" src="/assets/vf-segment-rate.js?v=sr4"></script>\n'
TARGET = '/data/runtime/vf-segments.json'


def patch_html(text):
    if '/assets/vf-segment-rate.js' in text:
        return re.sub(r'(/assets/vf-segment-rate\.js)\?v=[^"\s]+', r'\1?v=sr4', text)
    if text.count('</head>') != 1:
        raise RuntimeError('segment rate: </head> missing or ambiguous')
    return text.replace('</head>', TAG + '</head>', 1)


def link(public, target=TARGET):
    path = Path(public) / 'vf-segments.json'
    if path.is_symlink() and os.readlink(path) == target:
        return False
    if path.exists() and not path.is_symlink():
        raise RuntimeError('segment rate: vf-segments.json exists and is no link')
    path.unlink(missing_ok=True)
    path.symlink_to(target)
    return True


if __name__ == '__main__':
    public = Path(sys.argv[1])
    index = public / 'index.html'
    old = index.read_text(encoding='utf-8')
    new = patch_html(old)
    if new != old:
        index.write_text(new, encoding='utf-8')
    print('html', 'changed' if new != old else 'unchanged', '| link', 'made' if link(public) else 'there')
