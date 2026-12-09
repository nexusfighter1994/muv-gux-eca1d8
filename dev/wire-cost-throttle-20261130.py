#!/usr/bin/env python3
"""One-time edit (2026-11-30): registers the cost summary throttle in the image build. Idempotent; every anchor
must fit exactly once, else nothing is written.
Usage: wire-cost-throttle-20261130.py <vf-custom dir> [--write]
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


# 1. apply.py: the hook right behind the chunk-auth-retry hook (both code paths of node()) and the note for
#    reports of older builds.
edit("apply.py", [
    ("        text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "        note('node.chunkAuthRetry', True)\n",
     "        text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "        note('node.chunkAuthRetry', True)\n"
     "        text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "        note('node.costSummaryThrottle', True)\n", 1),
    ("    text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "    note('node.chunkAuthRetry', True)\n",
     "    text = runpy.run_path(str(HERE / 'chunk-auth-retry-install.py'))['patch_node'](text)\n"
     "    note('node.chunkAuthRetry', True)\n"
     "    text = runpy.run_path(str(HERE / 'cost-summary-throttle-install.py'))['patch_node'](text)\n"
     "    note('node.costSummaryThrottle', True)\n", 1),
    ("            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.chunkAuthRetry': 'ok'}}\n",
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.chunkAuthRetry': 'ok'}}\n"
     "        if 'node.costSummaryThrottle' not in previous['report']:\n"
     "            # Added 2026-11-30 (cost-summary-throttle-install.py); node() installs it right behind the chunk-auth-retry hook.\n"
     "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.costSummaryThrottle': 'ok'}}\n", 1),
], "cost-summary-throttle-install.py")

# 2. The hook gate (two copies that must stay identical): the new hook is required from now on.
for name in ("validate-hook-report.py", "update-tools/validate-hook-report.py"):
    edit(name, [('    "node.chunkAuthRetry",\n', '    "node.chunkAuthRetry",\n    "node.costSummaryThrottle",\n', 1)], '"node.costSummaryThrottle"')

# 3. custom.mjs: the two functions the bundle hook calls.
edit("node/custom.mjs", [
    ("import chunkAuthRetry from './chunk-auth-retry.cjs';\n",
     "import chunkAuthRetry from './chunk-auth-retry.cjs';\nimport costThrottle from './cost-recompute-throttle.cjs';\n", 1),
    ("  globalThis.__vfChunkAuthRetry = { stats: wrapped.stats, version: chunkAuthRetry.VERSION };\n  return wrapped;\n}\n",
     "  globalThis.__vfChunkAuthRetry = { stats: wrapped.stats, version: chunkAuthRetry.VERSION };\n  return wrapped;\n}\n"
     "\n"
     "// Cost summary throttle (cost-summary-throttle-install.py, 2026-11-30): the app rebuilds a video's whole cost\n"
     "// summary after every usage row, which held the API main thread for minutes on a video with a long history.\n"
     "// The summary is rebuilt at most once per 15 s per video (plus once when a window ends); the finishing step of\n"
     "// a video still gets a fresh one. Any failure here keeps the native functions.\n"
     "export function wrapCostSummary(original) {\n"
     "  if (typeof original !== 'function' || original.__vfCostThrottle) return original;\n"
     "  const instance = costThrottle.create(original);\n"
     "  globalThis.__vfCostThrottle = { stats: instance.stats, version: costThrottle.VERSION, finishing: instance.finishing,\n"
     "    pending: instance.pending, size: instance.size };\n"
     "  return instance.summary;\n"
     "}\n"
     "\n"
     "export function wrapCostFinishing(original) {\n"
     "  const instance = globalThis.__vfCostThrottle;\n"
     "  if (typeof original !== 'function' || original.__vfCostFinishing || !instance || typeof instance.finishing !== 'function') return original;\n"
     "  return instance.finishing(original);\n"
     "}\n", 1),
], "wrapCostSummary")

if write:
    for path, text in planned.items():
        path.write_text(text, encoding="utf-8", newline="\n")
    print("written:", len(planned), "file(s)")
else:
    print("dry run:", len(planned), "file(s) would change")
