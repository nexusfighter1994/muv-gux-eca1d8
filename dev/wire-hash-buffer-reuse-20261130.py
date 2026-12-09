#!/usr/bin/env python3
"""One-time edit (2026-11-30): puts the buffer-reusing file hasher (node/hash-buffer-reuse.cjs) on top of the
cooperative hasher that custom.mjs hands to the bundle (lRa=__vfCustom.createFinalHasher(lRa)).
No bundle hook changes, so apply.py and the hook gate stay as they are (apply.py copies the whole node/ directory).
Idempotent; every anchor must fit exactly once, else nothing is written.
Usage: wire-hash-buffer-reuse-20261130.py <vf-custom dir> [--write]
"""
import sys
from pathlib import Path

root = Path(sys.argv[1])
write = "--write" in sys.argv
path = root / "node" / "custom.mjs"
text = path.read_text(encoding="utf-8")
if "hash-buffer-reuse.cjs" in text:
    print("node/custom.mjs already wired")
    raise SystemExit(0)
if not (root / "node" / "hash-buffer-reuse.cjs").exists():
    raise SystemExit("node/hash-buffer-reuse.cjs is missing")

steps = [
    ("import finalHash from './final-hash.cjs';\n",
     "import finalHash from './final-hash.cjs';\nimport hashBufferReuse from './hash-buffer-reuse.cjs';\n"),
    ("export function createFinalHasher(original, options) {\n"
     "  return modEnabled('streamCompat') ? finalHash.createFinalHasher(original, options) : original;\n"
     "}\n",
     "export function createFinalHasher(original, options) {\n"
     "  if (!modEnabled('streamCompat')) return original;\n"
     "  const cooperative = finalHash.createFinalHasher(original, options);\n"
     "  // hash-buffer-reuse.cjs (2026-11-30): the same hashes without a new 1 MB Buffer per block. The cooperative\n"
     "  // hasher reads through an fs.ReadStream, which allocates a fresh Buffer per read: 12 MB per second of 1 MB\n"
     "  // Buffers, the main reason V8 started a full garbage collection of the API every ~9 s.\n"
     "  // Off: /data/runtime/vf-hash-buffer-reuse.json {\"enabled\": false} (read at start), at run time\n"
     "  // globalThis.__vfHashReuse.state.enabled = false. Any failure here keeps the cooperative hasher.\n"
     "  try {\n"
     "    if (options && options.onlyFinalFiles) return cooperative;\n"
     "    const state = { enabled: true };\n"
     "    try {\n"
     "      const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-hash-buffer-reuse.json', 'utf8'));\n"
     "      if (knob && knob.enabled === false) state.enabled = false;\n"
     "    } catch { /* no knob file: on */ }\n"
     "    const reusing = hashBufferReuse.createReusingHasher(cooperative, { enabled: () => state.enabled });\n"
     "    globalThis.__vfHashReuse = { stats: reusing.stats, version: hashBufferReuse.VERSION, state };\n"
     "    return reusing;\n"
     "  } catch (error) {\n"
     "    console.warn('[vf-custom] hash-buffer-reuse not installed: ' + (error && error.message));\n"
     "    return cooperative;\n"
     "  }\n"
     "}\n"),
]
if text.count("import fs from 'node:fs';\n") != 1:
    raise SystemExit("custom.mjs does not import fs the expected way")
for old, new in steps:
    found = text.count(old)
    if found != 1:
        raise SystemExit(f"anchor fits {found} places, expected 1: {old.strip()[:70]!r}")
    text = text.replace(old, new)
if write:
    path.write_text(text, encoding="utf-8", newline="\n")
    print("node/custom.mjs written")
else:
    print("dry run: node/custom.mjs would change (import + createFinalHasher)")
