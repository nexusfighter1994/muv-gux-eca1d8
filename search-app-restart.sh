#!/bin/bash
# Restarts ONLY the search app (uvicorn :8093) inside the vidforge container and puts back what a start loses:
#   - the open-file limit (prlimit 65536, see vf-search-nofile)
#   - the worker count: the app starts with 3 workers and the API only sends its value on a settings
#     change, so the unchanged provider limits are sent once more through the app's own settings handler
# Usage: search-app-restart.sh [rollback-file ...]
#   Each rollback-file is a path inside the container that has a backup next to it, given as
#   path=backup. When /health does not answer within 180 s, the backups are copied back and the app is
#   restarted once more.
set -u
C=${VF_CONTAINER:-aufsetzen-vidforge}
LOG=/var/log/vf-search-nofile.log
PAT="[u]vicorn app.main:app --host 127.0.0.1 --port 8093"
stamp() { date -u +%H:%M:%SZ; }
health() { docker exec $C curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8093/health 2>/dev/null; }
limit() { prlimit --nofile=65536:524288 --pid "$1" 2>/dev/null; }

OLD=$(pgrep -f "$PAT" | head -1)
[ -n "$OLD" ] || { echo "search app not running?"; exit 2; }
T0=$(date +%s)
echo "$(stamp) TERM host pid $OLD"
kill -TERM "$OLD"
for i in $(seq 1 90); do kill -0 "$OLD" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$OLD" 2>/dev/null; then
  echo "$(stamp) still alive after 45 s -> KILL (state is in the database, tasks are put back at start)"
  kill -KILL "$OLD"; sleep 1
fi
NEW=""
for i in $(seq 1 60); do
  NEW=$(pgrep -f "$PAT" | head -1)
  [ -n "$NEW" ] && [ "$NEW" != "$OLD" ] && break
  sleep 0.5
done
[ -n "$NEW" ] && limit "$NEW"
UP=""
for i in $(seq 1 180); do
  [ "$(health)" = "200" ] && { UP=1; break; }
  CUR=$(pgrep -f "$PAT" | head -1)
  if [ -n "$CUR" ] && [ "$CUR" != "$NEW" ]; then NEW=$CUR; limit "$NEW"; echo "$(stamp) pid changed to $NEW (crash loop?)"; fi
  sleep 1
done
if [ -z "$UP" ]; then
  echo "$(stamp) NO /health after 180 s"
  docker logs --since 4m $C 2>&1 | grep "\[search\]" | grep -v " INFO" | tail -25 | cut -c1-300
  if [ $# -gt 0 ]; then
    for pair in "$@"; do
      docker exec $C sh -c "[ -e '${pair#*=}' ] && cp -p '${pair#*=}' '${pair%%=*}'" && echo "rolled back ${pair%%=*}"
    done
    CUR=$(pgrep -f "$PAT" | head -1); [ -n "$CUR" ] && kill -TERM "$CUR"
    echo "$(stamp) search app restart FAILED, files rolled back, app restarting with the backups" | tee -a $LOG
  fi
  exit 3
fi
DOWN=$(( $(date +%s) - T0 ))
echo "$(stamp) /health 200 after ${DOWN} s, host pid $OLD -> $NEW, nofile $(grep 'open files' /proc/$NEW/limits | awk '{print $4"/"$5}')"
echo "$(stamp) search app restarted (host pid $OLD -> $NEW, outage ${DOWN} s, nofile 65536)" >> $LOG

# Worker count: resend the unchanged provider limits through the app's settings handler.
BODY=$(python3 - <<'PY'
import json, sqlite3
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro", uri=True, timeout=5)
row = db.execute("select value_json from app_settings where key = 'general'").fetchone()
limits = (json.loads(row[0]) if row else {}).get("providerLimitOverrides")
print(json.dumps({"providerLimitOverrides": limits}) if isinstance(limits, dict) and limits else "")
PY
)
if [ -n "$BODY" ]; then
  OUT=$(/opt/aufsetzen/claude-watch/rp/set-route-run.sh general "$BODY" 2>&1 | tail -1 | cut -c1-120)
  echo "$(stamp) provider limits resent: $OUT"
  sleep 3
else
  echo "$(stamp) no providerLimitOverrides in the settings: worker count stays at the app default"
fi
docker exec $C curl -s -m 5 http://127.0.0.1:8093/health; echo
