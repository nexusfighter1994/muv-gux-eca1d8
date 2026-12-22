#!/bin/bash
# Read-only (2026-12-22): records the API's CPU profile back to back for <minutes> and keeps only stretches >= 1.5 s, with the disk state.
# usage: stall-recorder.sh [minutes] ; result /var/log/vf-stalls.log
E=$(( $(date +%s) + ${1:-15}*60 )); L=/var/log/vf-stalls.log
exec 9>/run/vf-stall-recorder.lock; flock -n 9 || exit 0
docker exec aufsetzen-vidforge test -f /tmp/cpustall.mjs || docker cp -q /opt/aufsetzen/claude-watch/rp/cpustall.mjs aufsetzen-vidforge:/tmp/cpustall.mjs
( while [ "$(date +%s)" -lt "$E" ]; do echo "$(date -u +%T) $(sed -n 1p /proc/pressure/io | cut -d' ' -f2) $(sed -n 2p /proc/pressure/io | cut -d' ' -f2) $(grep -E '^(Dirty|Writeback):' /proc/meminfo | tr -s ' ' | cut -d' ' -f2 | tr '\n' ' ')"; sleep 2; done > /run/vf-stall-io.txt ) 9>&- &
while [ "$(date +%s)" -lt "$E" ]; do
  o=$(docker exec aufsetzen-vidforge timeout 130 node /tmp/cpustall.mjs 85 1500 2>&1 | grep -E "^--|busy|biggest|self|^ +[0-9]+ ms" | cut -c1-360)
  if echo "$o" | grep -q "^--"; then { echo "=== $(date -u +%FT%T)"; echo "$o" | grep -E "busy|^--|biggest"; echo "$o" | sed -n '/self/,/biggest/p' | head -4; } >> "$L"; fi
done
wait
