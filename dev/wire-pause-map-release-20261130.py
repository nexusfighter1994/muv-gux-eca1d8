#!/usr/bin/env python3
"""One-time edit (2026-11-30): registers the pause map release in the image build. Idempotent; every anchor
must fit exactly once, else nothing is written.
Usage: wire-pause-map-release-20261130.py <vf-custom dir> [--write]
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


edit("apply.py", [
    ("        text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "        note('node.costSummaryThrottle', True)\n",
     "        text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "        note('node.costSummaryThrottle', True)\n"
     "        text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "        note('node.pauseMapRelease', True)\n", 1),
    ("    text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "    note('node.costSummaryThrottle', True)\n",
     "    text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "    note('node.costSummaryThrottle', True)\n"
     "    text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "    note('node.pauseMapRelease', True)\n", 1),
    ("            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.costSummaryThrottle': 'ok'}}\n",
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.costSummaryThrottle': 'ok'}}\n"
     "        if 'node.pauseMapRelease' not in previous['report']:\n"
     "            # Added 2026-11-30 (pause-map-release-install.py); node() installs it right behind the cost-summary-throttle hook.\n"
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.pauseMapRelease': 'ok'}}\n", 1),
], "pause-map-release-install.py")

for name in ("validate-hook-report.py", "update-tools/validate-hook-report.py"):
    edit(name, [('    "node.costSummaryThrottle",\n', '    "node.costSummaryThrottle",\n    "node.pauseMapRelease",\n', 1)], '"node.pauseMapRelease"')

edit("node/custom.mjs", [
    ("import costThrottle from './cost-recompute-throttle.cjs';\n",
     "import costThrottle from './cost-recompute-throttle.cjs';\nimport pauseMapRelease from './pause-map-release.cjs';\n", 1),
    ("export function wrapCostFinishing(original) {\n"
     "  const instance = globalThis.__vfCostThrottle;\n"
     "  if (typeof original !== 'function' || original.__vfCostFinishing || !instance || typeof instance.finishing !== 'function') return original;\n"
     "  return instance.finishing(original);\n"
     "}\n",
     "export function wrapCostFinishing(original) {\n"
     "  const instance = globalThis.__vfCostThrottle;\n"
     "  if (typeof original !== 'function' || original.__vfCostFinishing || !instance || typeof instance.finishing !== 'function') return original;\n"
     "  return instance.finishing(original);\n"
     "}\n"
     "\n"
     "// Pause map release (pause-map-release-install.py, 2026-11-30): the app's pause action sweeps a video's waiting\n"
     "// lane requests but not its waiting 3D map renders, which wait in a serial queue of their own; a video could stay\n"
     "// in \"pausing\" for hours (db3aa71f: 114 min), not resumable and holding a video slot. The waiting maps are\n"
     "// handed back with the app's own function. Any failure here keeps the native pause action.\n"
     "export function wrapPauseMapRelease(original, native = {}) {\n"
     "  if (typeof original !== 'function' || original.__vfPauseMapRelease || typeof native.release !== 'function') return original;\n"
     "  const wrapped = pauseMapRelease.wrapPause(original, { release: native.release });\n"
     "  globalThis.__vfPauseMapRelease = { stats: wrapped.stats, version: pauseMapRelease.VERSION };\n"
     "  return wrapped;\n"
     "}\n", 1),
], "wrapPauseMapRelease")

if write:
    for path, text in planned.items():
        path.write_text(text, encoding="utf-8", newline="\n")
    print("written:", len(planned), "file(s)")
else:
    print("dry run:", len(planned), "file(s) would change")
