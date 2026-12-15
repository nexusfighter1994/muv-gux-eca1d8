#!/usr/bin/env python3
"""Reads the API monitor (rp/apimon-install.js): the 10-min lines and the hourly heap snapshots.
Prints which allocation sites GROW from snapshot to snapshot (memory still alive since the monitor started).
Usage: heapgrow.py [lines]   (default 8 last monitor lines)"""
import json, glob, os, sys
D = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime"
n = int(sys.argv[1]) if len(sys.argv) > 1 else 8
try:
    L = [json.loads(x) for x in open(D + "/vf-api-mon.log") if x.strip()]
    print("Uhrzeit Z | Laufzeit h | Heap MB (alt/gross) | Buffer MB | volle GCs (Pause s) | junge GCs (s) | inkrementell s | ausgelastet % | Verzug p50/p99/max ms | Freigaben")
    for j in L[-n:]:
        print(" %s | %5.2f | %4d (%d/%d) | %4d | %3d (%.1f) | %4d (%.1f) | %.1f | %5.1f | %s/%s/%s | %s" % (j["t"][11:16], j["upH"], j["heapUsed"], j["old"], j["lo"], j["arrayBuffers"], j["fullGc"], j["fullGcS"], j["youngGc"], j["youngGcS"], j["incGcS"], j["busy"], j["lagP50"], j["lagP99"], j["lagMax"], j.get("release")))
except Exception as e:
    print("no monitor lines:", e)
dirs = sorted(glob.glob(D + "/heaplive-*"))
if not dirs: sys.exit()
S = [json.load(open(f)) for f in sorted(glob.glob(dirs[-1] + "/snap-*.json"))]
print("\nSchnappschuesse in", os.path.basename(dirs[-1]), ":", ", ".join("%dh=%d MB (heap %d MB)" % (s["hours"], s["aliveSampled"] / 1048576, s["heapUsed"] / 1048576) for s in S))
if len(S) < 2: sys.exit()
a, b = S[0], S[-1]; A = {x["site"]: x for x in a["sites"]}; rows = []
for x in b["sites"]:
    d = x["bytes"] - A.get(x["site"], {"bytes": 0})["bytes"]; rows.append((d, x))
print("Wachstum von %dh auf %dh je Stelle (MB), groesste zuerst:" % (a["hours"], b["hours"]))
for d, x in sorted(rows, key=lambda r: -r[0])[:14]:
    print("  %+8.1f  jetzt %7.1f  %s" % (d / 1048576, x["bytes"] / 1048576, x["site"]))
    for pv, p in x["paths"][:2]: print("             %7.1f  %s" % (pv / 1048576, p[:330]))
