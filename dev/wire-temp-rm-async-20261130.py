#!/usr/bin/env python3
"""One-time edit (2026-11-30): loads node/temp-rm-async.cjs when custom.mjs is loaded (before the app runs), so the
b-roll analysis folders are renamed and deleted in the background instead of a blocking fs.rmSync on the API main
thread. No bundle hook, so apply.py and the hook gate stay as they are (apply.py copies the whole node/ directory).
Idempotent; every anchor must fit exactly once, else nothing is written.
Usage: wire-temp-rm-async-20261130.py <vf-custom dir> [--write]
"""
import sys
from pathlib import Path

root = Path(sys.argv[1])
write = "--write" in sys.argv
path = root / "node" / "custom.mjs"
text = path.read_text(encoding="utf-8")
if "temp-rm-async.cjs" in text:
    print("node/custom.mjs already wired")
    raise SystemExit(0)
if not (root / "node" / "temp-rm-async.cjs").exists():
    raise SystemExit("node/temp-rm-async.cjs is missing")

anchor = "import abortAnyRelay from './abort-any-relay.cjs';\n"
if text.count(anchor) != 1:
    raise SystemExit(f"import anchor fits {text.count(anchor)} places, expected 1")
if text.count("import fs from 'node:fs';\n") != 1:
    raise SystemExit("custom.mjs does not import fs the expected way")
text = text.replace(anchor, anchor + "import tempRmAsync from './temp-rm-async.cjs';\n")
block = """
// Background delete of the b-roll analysis folders (temp-rm-async.cjs, 2026-11-30). The app removes
// /data/tmp/vidforge-video-search/analyze-<uuid> with fs.rmSync on its main thread; on the busy disk that blocked
// the API for up to seconds per folder. The folder is renamed (its path is free at once) and deleted in the
// background. Off: /data/runtime/vf-temp-rm-async.json {"enabled": false} (read at start), at run time
// globalThis.__vfTempRmAsync.uninstall(). Any failure here leaves Node's own rmSync in place.
try {
  let tempRmEnabled = true;
  try {
    const knob = JSON.parse(fs.readFileSync('/data/runtime/vf-temp-rm-async.json', 'utf8'));
    if (knob && knob.enabled === false) tempRmEnabled = false;
  } catch { /* no knob file: on */ }
  if (tempRmEnabled && !globalThis.__vfTempRmAsync) globalThis.__vfTempRmAsync = tempRmAsync.install({});
} catch (error) {
  console.warn('[vf-custom] temp-rm-async not installed: ' + (error && error.message));
}
"""
text = text.rstrip("\n") + "\n" + block
if write:
    path.write_text(text, encoding="utf-8", newline="\n")
    print("node/custom.mjs written")
else:
    print("dry run: node/custom.mjs would change (import + load block at the end)")
