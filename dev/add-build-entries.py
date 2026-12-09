#!/usr/bin/env python3
"""One-time edit (2026-11-30): gives the two search installers an entry for the image build (apply.py).
Idempotent. Usage: add-build-entries.py <vf-custom dir>"""
import sys
from pathlib import Path

root = Path(sys.argv[1])


def edit(name, pairs):
    path = root / name
    text = path.read_text(encoding="utf-8")
    if "def build(" in text:
        print(name, "already has build()")
        return
    for old, new in pairs:
        if text.count(old) != 1:
            raise SystemExit(f"{name}: anchor not found exactly once: {old[:50]!r}")
        text = text.replace(old, new, 1)
    compile(text, name, "exec")
    path.write_text(text, encoding="utf-8", newline="\n")
    print(name, "build() added")


edit("search-direct-bing-install.py", [
    ('SUFFIX = ".before-direct-bing-20261130"\n',
     'SUFFIX = ".before-direct-bing-20261130"\n'
     '# Backups are for patching a running container by hand; the image build (build()) switches them off.\n'
     'BACKUPS = True\n'),
    ('def keep_backup(path):\n    backup = path + SUFFIX\n',
     'def keep_backup(path):\n    if not BACKUPS:\n        return\n    backup = path + SUFFIX\n'),
    ('def main():\n    only = sys.argv[1] if len(sys.argv) > 1 else "all"\n',
     'def build():\n'
     '    """Entry for the image build (apply.py): the engine file, settings.yml and the search app\'s engine list.\n'
     '    runtime-settings.yml is written by the search app at its start from settings.yml, so it does not exist\n'
     '    in the image yet and is skipped. No backup files are left in the image. Raises SystemExit when an\n'
     '    anchor is missing, which stops the build."""\n'
     '    global BACKUPS\n'
     '    BACKUPS = False\n'
     '    results = {ENGINE_FILE: install_engine()}\n'
     '    for path in SETTINGS:\n'
     '        if os.path.exists(path):\n'
     '            results[os.path.basename(path)] = patch_settings(path)\n'
     '        elif path == SETTINGS[0]:\n'
     '            raise SystemExit("%s is missing" % path)\n'
     '    results[os.path.basename(SEARXNG_PY)] = patch_python(SEARXNG_PY)\n'
     '    return results\n'
     '\n\n'
     'def main():\n    only = sys.argv[1] if len(sys.argv) > 1 else "all"\n'),
])

edit("search-brave-images-install.py", [
    ('def main() -> None:\n',
     'def build(path: str = PATH) -> str:\n'
     '    """Entry for the image build (apply.py): the same edit without a backup file. Needs the direct Bing\n'
     '    entry (search-direct-bing-install.py) to be in the list first; stops the build when it is not."""\n'
     '    with open(path, encoding="utf-8") as handle:\n'
     '        source = handle.read()\n'
     '    patched = patch(source)\n'
     '    if patched is None:\n'
     '        return "unchanged"\n'
     '    with open(path, "w", encoding="utf-8") as handle:  # in place: owner and mode stay\n'
     '        handle.write(patched)\n'
     '    return "patched"\n'
     '\n\n'
     'def main() -> None:\n'),
])
