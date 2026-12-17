#!/usr/bin/env python3
"""perf-stacks.py (17.12.2026): read `perf script` output of perf-hourly.sh and print the most common call stacks per event,
first app/JS frames only (libc, kernel and V8 internals dropped), optionally inside a time window.
Usage: perf-stacks.py <perf.data> [from_s_offset to_s_offset]"""
import collections, os, re, subprocess, sys

D = "/opt/aufsetzen/claude-watch/perf"
env = dict(os.environ, LD_LIBRARY_PATH=D + "/root/usr/lib/x86_64-linux-gnu")
out = subprocess.run([D + "/root/usr/bin/perf", "script", "-i", sys.argv[1], "-F", "time,event,ip,sym,dso"],
                     capture_output=True, text=True, env=env, errors="replace").stdout
lo = float(sys.argv[2]) if len(sys.argv) > 3 else None
hi = float(sys.argv[3]) if len(sys.argv) > 3 else None
SKIP = re.compile(r"\[kernel|libc\.so|libpthread|\[unknown\]|vdso|ld-linux")
stacks = {"cpu-clock": collections.Counter(), "pread64": collections.Counter()}
t0 = None
per_sec = collections.Counter()
for block in out.split("\n\n"):
    lines = [l for l in block.splitlines() if l.strip()]
    if not lines:
        continue
    head = lines[0]
    m = re.search(r"(\d+\.\d+):\s+(\S+):", head)
    if not m:
        continue
    t = float(m.group(1)); ev = "pread64" if "pread64" in m.group(2) else "cpu-clock"
    t0 = t if t0 is None else t0
    rel = t - t0
    if lo is not None and not (lo <= rel <= hi):
        continue
    per_sec[(int(rel), ev)] += 1
    frames = []
    for l in lines[1:]:
        p = l.strip().split(None, 1)
        if len(p) < 2 or SKIP.search(p[1]):
            continue
        sym = re.sub(r"\s*\(.*\)$", "", p[1]).strip()
        if sym.startswith(("Builtin:", "Bytecode", "v8::", "node::", "uv_", "Stub:", "BytecodeHandler")):
            continue
        frames.append(sym[:90])
    js = [f for f in frames if f.startswith("JS:")][:6]
    native = [f for f in frames if not f.startswith("JS:")][:2]
    stacks[ev][" < ".join(native + js) or "(no app frame)"] += 1
print("first sample t0=%.3f; samples per 2 s (cpu / pread64):" % (t0 or 0))
secs = sorted({s for s, _ in per_sec})
print(" ".join("%d:%d/%d" % (s, per_sec[(s, "cpu-clock")], per_sec[(s, "pread64")]) for s in secs if s % 2 == 0))
for ev, c in stacks.items():
    print("== %s: %d samples, top stacks" % (ev, sum(c.values())))
    for k, n in c.most_common(10):
        print("%6d  %s" % (n, k))
