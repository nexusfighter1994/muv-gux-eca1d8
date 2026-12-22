#!/bin/bash
# home-pool-restart.sh (2026-12-21): restarts only the Home pool manager (pc_home_pool.py), no job is aborted and
# there is no gap. The manager is started by the API once and nobody restarts it. Steps: end the old manager, start a
# new one from the API process (same command and environment as home-queue.mjs tick()); the old consumers keep working
# until the new ones are ready (WANT, default 20), then SIGTERM lets them finish their current job and exit.
# Needs the open inspector (evp.mjs in the container). Runs up to ~80 s.
set -u
C=aufsetzen-vidforge
D=/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime
MGR=$(pgrep -f "pc_home_pool.py$"); OLD=$(pgrep -f "pc_home_pool.py consume")
[ "$(echo "$MGR" | wc -w)" = 1 ] || { echo "expected one manager, found: $MGR"; exit 1; }
docker exec $C python3 -m py_compile /app/engines/fflow/src/core/pc_home_pool.py || exit 1
docker cp /opt/aufsetzen/claude-watch/rp/evp.mjs $C:/tmp/evp.mjs >/dev/null
JS='(()=>{const cp=process.getBuiltinModule("child_process");const p=cp.spawn("python",["/app/engines/fflow/src/core/pc_home_pool.py"],{cwd:"/app/engines/fflow",detached:true,stdio:"ignore"});p.unref();return "new manager, container pid "+p.pid})()'
OLDPID=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]+"/pc-home-pool.json")).get("pid"))' "$D")
kill -9 $MGR; sleep 0.5
docker exec -e PORT=9229 $C timeout 30 node /tmp/evp.mjs "$(printf %s "$JS" | base64 -w0)"
echo "old consumers keep working until the new ones are ready: $(echo $OLD | wc -w)"
show() { python3 -c '
import json,sys,time
p=json.load(open(sys.argv[1]+"/pc-home-pool.json"))
print((p.get("readyWorkers") or 0) if str(p.get("pid"))!=sys.argv[3] else 0, "age %.0fs pid %s warm %s min %s ceiling %s target %s ready %s active %s | old left %s"%(time.time()-p["checkedAt"]/1000,p.get("pid"),p.get("warm"),p.get("min"),p.get("ceiling"),p.get("target"),p.get("readyWorkers"),p.get("activeWorkers"),sys.argv[2]))' "$D" "$1" "$OLDPID"; }  # the old manager's last status does not count
SENT=0
for i in $(seq 1 26); do
  sleep 3
  LEFT=0; for p in $OLD; do [ -d /proc/$p ] && LEFT=$((LEFT+1)); done
  OUT=$(show $LEFT); READY=${OUT%% *}
  [ $((i % 4)) = 0 ] && echo "$OUT" | cut -d" " -f2-
  if [ $SENT = 0 ] && { { [ "$READY" -ge "${WANT:-20}" ] && [ $i -gt 3 ]; } || [ $i -ge 20 ]; }; then
    kill -TERM $OLD 2>/dev/null; SENT=1; echo "after $((i * 3)) s: $READY new ones ready, old consumers told to finish"
  fi
  [ $SENT = 1 ] && [ $LEFT -lt 5 ] && break
done
show $LEFT | cut -d" " -f2-
