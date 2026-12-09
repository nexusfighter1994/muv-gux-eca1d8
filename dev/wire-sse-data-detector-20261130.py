#!/usr/bin/env python3
"""One-time edit (2026-11-30): registers the allocation-free data check for LLM streams in the image build.
Idempotent; every anchor must fit exactly once, else nothing is written.
Usage: wire-sse-data-detector-20261130.py <vf-custom dir> [--write]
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
    ("        text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "        note('node.pauseMapRelease', True)\n",
     "        text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "        note('node.pauseMapRelease', True)\n"
     "        text = runpy.run_path(str(HERE / 'sse-data-detector-install.py'))['patch_node'](text)\n"
     "        note('node.sseDataDetector', True)\n", 1),
    ("    text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "    note('node.pauseMapRelease', True)\n",
     "    text = runpy.run_path(str(HERE / 'pause-map-release-install.py'))['patch_node'](text)\n"
     "    note('node.pauseMapRelease', True)\n"
     "    text = runpy.run_path(str(HERE / 'sse-data-detector-install.py'))['patch_node'](text)\n"
     "    note('node.sseDataDetector', True)\n", 1),
    ("            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.pauseMapRelease': 'ok'}}\n",
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.pauseMapRelease': 'ok'}}\n"
     "        if 'node.sseDataDetector' not in previous['report']:\n"
     "            # Added 2026-11-30 (sse-data-detector-install.py); node() installs it right behind the pause-map-release hook.\n"
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.sseDataDetector': 'ok'}}\n", 1),
], "sse-data-detector-install.py")

for name in ("validate-hook-report.py", "update-tools/validate-hook-report.py"):
    edit(name, [('    "node.pauseMapRelease",\n', '    "node.pauseMapRelease",\n    "node.sseDataDetector",\n', 1)], '"node.sseDataDetector"')

edit("node/custom.mjs", [
    ("import pauseMapRelease from './pause-map-release.cjs';\n",
     "import pauseMapRelease from './pause-map-release.cjs';\nimport sseDataDetector from './sse-data-detector.cjs';\n", 1),
    ("  const wrapped = pauseMapRelease.wrapPause(original, { release: native.release });\n"
     "  globalThis.__vfPauseMapRelease = { stats: wrapped.stats, version: pauseMapRelease.VERSION };\n"
     "  return wrapped;\n"
     "}\n",
     "  const wrapped = pauseMapRelease.wrapPause(original, { release: native.release });\n"
     "  globalThis.__vfPauseMapRelease = { stats: wrapped.stats, version: pauseMapRelease.VERSION };\n"
     "  return wrapped;\n"
     "}\n"
     "\n"
     "// Allocation-free data check for LLM streams (sse-data-detector-install.py, 2026-11-30): the app's check ran on\n"
     "// every chunk of every LLM answer and created a string per character (44 % of 157 MB of new memory per second;\n"
     "// the API spent a quarter of its time in garbage collection). Same state machine on character codes. Any\n"
     "// failure here keeps the native function.\n"
     "export function wrapSseDataDetector(original) {\n"
     "  if (typeof original !== 'function' || original.__vfSseDataDetector) return original;\n"
     "  const wrapped = sseDataDetector.wrapFactory(original);\n"
     "  globalThis.__vfSseDataDetector = { stats: wrapped.stats, version: sseDataDetector.VERSION };\n"
     "  return wrapped;\n"
     "}\n", 1),
], "wrapSseDataDetector")

if write:
    for path, text in planned.items():
        path.write_text(text, encoding="utf-8", newline="\n")
    print("written:", len(planned), "file(s)")
else:
    print("dry run:", len(planned), "file(s) would change")
