#!/usr/bin/env python3
"""One-time install (2026-12-01) of the alpha shrink wrapper on the Home PC.
  install-alpha-shrink.py <ffmpeg worker dir> [--write]
Copies alpha-shrink-worker.mjs (+ test) into <dir>/alpha-shrink, writes runtime/alpha-shrink.json if it is missing and
adds the command switch to pc_ffmpeg_worker.py (backup pc_ffmpeg_worker.py.before-alpha-shrink-20261201).
Idempotent; every anchor must fit exactly once, otherwise nothing is written. The running worker is not touched:
the change takes effect at its next start."""
import hashlib, py_compile, shutil, sys, tempfile
from pathlib import Path

target = Path(sys.argv[1]); write = "--write" in sys.argv
here = Path(__file__).resolve().parent
worker = target / "pc_ffmpeg_worker.py"
text = worker.read_text(encoding="utf-8")
MARK = "vf-custom:alpha-shrink-v1"
ANCHOR = "        attach_graphics(worker, graphics_root)\n"
BLOCK = '''        # vf-custom:alpha-shrink-v1 (2026-12-01): alpha animations over the 128 MB result limit were rendered and then
        # thrown away ("artifact size", 73 in 23 h); the server rendered them again. The wrapper runs the pinned worker
        # unchanged and only re-encodes such a result smaller (same ProRes 4444 format). Used only while
        # runtime/alpha-shrink.json exists; the wrapper reads "enabled" from it for every job.
        try:
            _shrink = Path(__file__).resolve().parent / 'alpha-shrink' / 'alpha-shrink-worker.mjs'
            _motion = getattr(getattr(worker, 'graphics', None), 'motion', None)
            if (_motion is not None and _shrink.is_file()
                    and (Path(__file__).resolve().parent / 'runtime' / 'alpha-shrink.json').is_file()):
                _pinned = list(_motion.command)
                if len(_pinned) == 3 and Path(_pinned[1]).name == 'worker.mjs':
                    _motion.command = [_pinned[0], str(_shrink), str(Path(_pinned[1]).parent), _pinned[2]]
                    print('[worker] alpha shrink wrapper active', file=sys.stderr, flush=True)
        except Exception as error:
            print(f'[worker] alpha shrink wrapper not installed: {error}', file=sys.stderr, flush=True)
'''
sha = lambda b: hashlib.sha256(b).hexdigest()[:12]
print("worker file", sha(worker.read_bytes()), "| wrapper", sha((here / "alpha-shrink-worker.mjs").read_bytes()))
if MARK in text:
    print("pc_ffmpeg_worker.py already has the switch")
    new_text = text
else:
    if text.count(ANCHOR) != 1:
        raise SystemExit("anchor fits %d places, expected 1" % text.count(ANCHOR))
    for needed in ("from pathlib import Path", "import sys"):
        if needed not in text:
            raise SystemExit("worker does not import as expected: " + needed)
    new_text = text.replace(ANCHOR, ANCHOR + BLOCK)
    with tempfile.TemporaryDirectory() as d:
        probe = Path(d) / "pc_ffmpeg_worker.py"; probe.write_text(new_text, encoding="utf-8", newline="\n" if "\r\n" not in text else "\r\n")
        py_compile.compile(str(probe), doraise=True)
    print("switch block fits; compiled without error")
if not write:
    print("dry run: nothing written"); raise SystemExit(0)
dest = target / "alpha-shrink"; dest.mkdir(exist_ok=True)
for name in ("alpha-shrink-worker.mjs", "alpha-shrink-worker.test.mjs"):
    shutil.copyfile(here / name, dest / name)
knob = target / "runtime" / "alpha-shrink.json"
if not knob.exists():
    knob.write_text('{"enabled": true, "targetMb": 116}\n', encoding="utf-8")
if new_text != text:
    backup = target / "pc_ffmpeg_worker.py.before-alpha-shrink-20261201"
    if not backup.exists(): shutil.copyfile(worker, backup)
    worker.write_bytes(new_text.encode("utf-8") if "\r\n" not in text else new_text.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-8"))
print("written: worker", sha(worker.read_bytes()), "| knob", knob.read_text().strip())
