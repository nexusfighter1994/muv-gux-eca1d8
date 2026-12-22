#!/usr/bin/env python3
"""ab-knob.py <file> <value A> <value B> <minutes per block> <blocks> (2026-12-21): switches a one-line knob file A,B,A,B,... and prints
speed-snap for the last (minutes - 2) minutes of every block. '-' = no file. Leaves A at the end; decide by the averages."""
import os, subprocess, sys, time
f, a, b, m, n = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), int(sys.argv[5])
def put(v):
    if v == "-":
        if os.path.exists(f): os.remove(f)
    else:
        with open(f + ".next", "w") as h: h.write(v)
        os.replace(f + ".next", f)
try:
    for i in range(n):
        v = (a, b)[i % 2]; put(v); time.sleep(m * 60)
        print("=== block %d value %s" % (i + 1, v), flush=True)
        print(subprocess.run([sys.executable, "/opt/aufsetzen/claude-watch/speed-snap.py", str(m - 2)], capture_output=True, text=True).stdout, flush=True)
finally:
    put(a); print("back to", a, flush=True)
