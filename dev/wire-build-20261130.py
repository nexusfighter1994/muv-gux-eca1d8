#!/usr/bin/env python3
"""One-time edit (2026-11-30, owner: "Machs in den build Script"): registers the fixes of that day in the image
build. Idempotent; every anchor must fit exactly once (or twice where stated), else nothing is written.
Usage: wire-build-20261130.py <vf-custom dir> [--write]
"""
import sys
from pathlib import Path

root = Path(sys.argv[1])
write = "--write" in sys.argv
planned = {}


def edit(name, steps, marker):
    path = root / name
    text = path.read_text(encoding="utf-8")
    if marker in text:
        print(name, "already wired")
        return
    for old, new, count in steps:
        found = text.count(old)
        if found != count:
            raise SystemExit(f"{name}: anchor fits {found} places, expected {count}: {old.strip()[:70]!r}")
        text = text.replace(old, new)
    if name.endswith(".py"):
        compile(text, name, "exec")
    planned[path] = text
    print(name, "edited")


# 1. apply.py: chunk-auth-retry hook right behind the auth-retry hook (both code paths of node()), the note for
#    reports of older builds, and the three search installers behind the search db-lock installer.
edit("apply.py", [
    ("        text = runpy.run_path(str(HERE / 'auth-retry-install.py'))['patch_node'](text)\n"
     "        note('node.authRetry', True)\n",
     "        text = runpy.run_path(str(HERE / 'auth-retry-install.py'))['patch_node'](text)\n"
     "        note('node.authRetry', True)\n"
     "        text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "        note('node.chunkAuthRetry', True)\n", 1),
    ("    text = runpy.run_path(str(HERE / 'auth-retry-install.py'))['patch_node'](text)\n"
     "    note('node.authRetry', True)\n",
     "    text = runpy.run_path(str(HERE / 'auth-retry-install.py'))['patch_node'](text)\n"
     "    note('node.authRetry', True)\n"
     "    text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "    note('node.chunkAuthRetry', True)\n", 1),
    ("            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.authRetry': 'ok'}}\n",
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.authRetry': 'ok'}}\n"
     "        if 'node.chunkAuthRetry' not in previous['report']:\n"
     "            # Added 2026-11-30 (chunk-auth-retry-install.py); node() installs it right behind the auth-retry hook.\n"
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.chunkAuthRetry': 'ok'}}\n", 1),
    ("    runpy.run_path(str(HERE / 'search-db-lock-install.py'))['install'](_search_db)\n"
     "    print('[vf-custom] search.dbLockSerialize: ok')\n",
     "    runpy.run_path(str(HERE / 'search-db-lock-install.py'))['install'](_search_db)\n"
     "    print('[vf-custom] search.dbLockSerialize: ok')\n"
     "    # Image search fixes of 2026-11-30. Each one stops the build when its anchors are gone: proxy health\n"
     "    # (dead proxies are paused and swapped), Bing through the system curl, brave.images in the engine list.\n"
     "    runpy.run_path(str(HERE / 'search-proxy-health-install.py'))['install'](_search_db.parent)\n"
     "    print('[vf-custom] search.proxyHealth: ok')\n"
     "    print('[vf-custom] search.directBing:', runpy.run_path(str(HERE / 'search-direct-bing-install.py'))['build']())\n"
     "    print('[vf-custom] search.braveImages:', runpy.run_path(str(HERE / 'search-brave-images-install.py'))['build']())\n", 1),
], "chunk-auth-retry-install.py")

# 2. The hook gate (two copies that must stay identical): the new hook is required from now on.
for name in ("validate-hook-report.py", "update-tools/validate-hook-report.py"):
    edit(name, [('    "node.authRetry",\n', '    "node.authRetry",\n    "node.chunkAuthRetry",\n', 1)], '"node.chunkAuthRetry"')

if write:
    for path, text in planned.items():
        path.write_text(text, encoding="utf-8", newline="\n")
    print("written:", len(planned), "file(s)")
else:
    print("dry run:", len(planned), "file(s) would change")
