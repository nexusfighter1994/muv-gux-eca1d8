#!/bin/sh
# perf-hourly.sh (17.12.2026): record the VidForge API main thread around its hourly stall (hh:02:22 UTC since the API
# start 15.12. ~13:02Z): on-CPU samples plus every pread64 entry, both with call stacks; JS names come from
# --perf-basic-prof-only-functions. Sampling and tracepoints only: no inspector, no pause.
# Usage: perf-hourly.sh <start HH:MM:SS UTC> <seconds> <out.data>
D=/opt/aufsetzen/claude-watch/perf
export LD_LIBRARY_PATH=$D/root/usr/lib/x86_64-linux-gnu
P=$D/root/usr/bin/perf
OUT=$3
NP=$(ps -eo pid,args | grep -E 'node.real .*dist/index.mjs' | grep -v grep | awk '{print $1}' | head -1)
CP=$(docker exec aufsetzen-vidforge sh -c "ps -eo pid,args | grep -E '[n]ode.real.*dist/index.mjs' | awk '{print \$1}' | head -1")
echo "host pid $NP container pid $CP"
now=$(date -u +%s); start=$(date -u -d "$1" +%s); [ "$start" -gt "$now" ] && sleep $((start-now))
date -u +%T
$P record -e cpu-clock -F 499 -e syscalls:sys_enter_pread64 -g -t "$NP" -o "$OUT" -- sleep "$2" 2>&1 | tail -2
docker cp aufsetzen-vidforge:/tmp/perf-$CP.map /tmp/perf-$NP.map
date -u +%T
