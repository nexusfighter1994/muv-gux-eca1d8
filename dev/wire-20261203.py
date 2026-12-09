"""Wire the 02./03.12. changes into the vf-custom build (owner 2026-12-03: "Alle unsere änderungen müssen ins build script").
Run in /opt/aufsetzen/vf-custom. Edits apply.py and both hook gates; idempotent; raises on anchor drift."""
from pathlib import Path

H = Path('.')


def edit(path, old, new, count=1):
    t = path.read_text(encoding='utf-8')
    if new in t:
        return 'unchanged'
    n = t.count(old)
    if n != count:
        raise SystemExit(f'{path}: anchor found {n}x (want {count}): {old[:80]!r}')
    path.write_text(t.replace(old, new), encoding='utf-8')
    return 'edited'


ap = H / 'apply.py'
# 1. older-report path: accept the two new keys for hook sets built before them
print(edit(ap,
    "        if 'fflow.fxEncodeWait' not in previous['report']:\n",
    "        if 'node.bundleSwitches' not in previous['report']:\n"
    "            # Added 2026-12-03 (bundle-switches-install.py); node() installs it right behind the thumbnail-guard hook.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.bundleSwitches': 'ok'}}\n"
    "        if 'node.bootHotInstalls' not in previous['report']:\n"
    "            # Added 2026-12-03 (boot-hot-installs-install.py); node() installs it right behind the bundle switches.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.bootHotInstalls': 'ok'}}\n"
    "        if 'fflow.fxEncodeWait' not in previous['report']:\n"))
# 2. both node() chains: behind the thumbnail guard
CALLS = ("text = runpy.run_path(str(HERE / 'bundle-switches-install.py'))['patch_node'](text)\n"
         "{i}note('node.bundleSwitches', True)\n"
         "{i}text = runpy.run_path(str(HERE / 'boot-hot-installs-install.py'))['patch_node'](text)\n"
         "{i}note('node.bootHotInstalls', True)\n")
for indent in ('        ', '    '):
    print(edit(ap,
        f"{indent}note('node.thumbnailGuard', True)\n{indent}{'write(bundle, text, crlf)' if indent == '        ' else 'text, _rp_state'}",
        f"{indent}note('node.thumbnailGuard', True)\n{indent}" + CALLS.format(i=indent)
        + f"{indent}{'write(bundle, text, crlf)' if indent == '        ' else 'text, _rp_state'}"))
# 3. search app on Python's asyncio loop (01.12.), next to the other search fixes
print(edit(ap,
    "    print('[vf-custom] search.braveImages:', runpy.run_path(str(HERE / 'search-brave-images-install.py'))['build']())\n",
    "    print('[vf-custom] search.braveImages:', runpy.run_path(str(HERE / 'search-brave-images-install.py'))['build']())\n"
    "    # 2026-12-01: the search app runs on Python's own asyncio loop (search-asyncio-loop/uvloop.py answers uvicorn's\n"
    "    # 'import uvloop' with ImportError); a stray uvicorn answer can no longer land in the search database file.\n"
    "    shutil.copy2(HERE / 'search-asyncio-loop' / 'uvloop.py', _search_db.parent.parent / 'uvloop.py')\n"
    "    print('[vf-custom] search.asyncioLoop: ok')\n"))
# 4. hook gates (must stay identical)
for gate in (H / 'validate-hook-report.py', H / 'update-tools' / 'validate-hook-report.py'):
    print(edit(gate, '    "node.thumbnailGuard",\n',
               '    "node.thumbnailGuard",\n    "node.bundleSwitches",\n    "node.bootHotInstalls",\n'))
