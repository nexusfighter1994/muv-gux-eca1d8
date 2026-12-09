#!/usr/bin/env python3
"""One-time edit (2026-11-30): loads the relays for AbortSignal.any (node/abort-any-relay.cjs) when custom.mjs is loaded,
that is before the app runs. No bundle hook, so apply.py and the hook gate stay as they are (apply.py copies the
whole node/ directory). Idempotent; every anchor must fit exactly once, else nothing is written.
Usage: wire-abort-any-relay-20261130.py <vf-custom dir> [--write]
"""
import sys
from pathlib import Path

root = Path(sys.argv[1])
write = "--write" in sys.argv
path = root / "node" / "custom.mjs"
text = path.read_text(encoding="utf-8")
if "abort-any-relay.cjs" in text:
    print("node/custom.mjs already wired")
    raise SystemExit(0)
if not (root / "node" / "abort-any-relay.cjs").exists():
    raise SystemExit("node/abort-any-relay.cjs is missing")

anchor = "import sseDataDetector from './sse-data-detector.cjs';\n"
if text.count(anchor) != 1:
    raise SystemExit(f"import anchor fits {text.count(anchor)} places, expected 1")
if text.count("import fs from 'node:fs';\n") != 1:
    raise SystemExit("custom.mjs does not import fs the expected way")
text = text.replace(anchor, anchor + "import abortAnyRelay from './abort-any-relay.cjs';\n")
block = """
// Relays for AbortSignal.any() on long-lived source signals (abort-any-relay.cjs, 2026-11-30). Node 22.23.5 leaves
// about 177 bytes per any() call on a source signal until that source dies, and walks all dependants of a source for
// every collected composite. With job signals that live for hours this grew the heap by the hour and made every full
// garbage collection slower (API stalls). Installed once at load, before the app runs.
// Off: /data/runtime/vf-abort-any-relay.json {"enabled": false} (read at start), at run time
// globalThis.__vfAnyRelay.uninstall(). Any failure here leaves Node's own function in place.
try {
  let relayEnabled = true;
  try {
    const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-abort-any-relay.json', 'utf8'));
    if (knob && knob.enabled === false) relayEnabled = false;
  } catch { /* no knob file: on */ }
  if (relayEnabled && !globalThis.__vfAnyRelay) globalThis.__vfAnyRelay = abortAnyRelay.install({});
} catch (error) {
  console.warn('[vf-custom] abort-any-relay not installed: ' + (error && error.message));
}
"""
text = text.rstrip("\n") + "\n" + block
if write:
    path.write_text(text, encoding="utf-8", newline="\n")
    print("node/custom.mjs written")
else:
    print("dry run: node/custom.mjs would change (import + load block at the end)")
