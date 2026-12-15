#!/bin/bash
# search-flush-restart.sh [--dry]
# Ends an image-search backlog spiral (see search-flush.py): sets the waiting tasks to expired, restarts ONLY the
# search app (search-app-restart.sh: nofile + worker count are put back) and sets the few tasks the old process still
# wrote after the first pass to expired as well. Tasks created after the restart are never touched.
set -u
C=${VF_CONTAINER:-aufsetzen-vidforge}
LOG=/var/log/vf-search-nofile.log
HERE=/opt/aufsetzen/claude-watch
stamp() { date -u +%H:%M:%SZ; }
flush() { docker exec -i -u 10001:10001 "$C" timeout 120 python3 - "$@" < "$HERE/search-flush.py" 2>&1 | tail -1; }

T0=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ "${1:-}" = "--dry" ]; then echo "$(stamp) $(flush "$T0" --dry)"; exit 0; fi
echo "$(stamp) before restart: $(flush "$T0")"
/opt/aufsetzen/vf-custom/search-app-restart.sh
RC=$?
echo "$(stamp) after restart: $(flush "$T0")"
echo "$(date -u +%FT%TZ) search backlog flushed (tasks before $T0) + search app restarted (rc $RC)" >> "$LOG"
exit $RC
