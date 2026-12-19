#!/bin/bash
# Gives the image search a fresh database when engines/search/db.sqlite starts with an HTTP response.
# Seen 21.11., 23.11. and 01.12.2026: the search app wrote one of its own answers into the file. Nothing in it
# can be read after that ("file is not a database") and every image search fails until the app has a new one.
#
# What it does: the damaged file is MOVED to /root/search-db-repair-auto/<time>/ (kept, not deleted), the search
# app is ended, its supervisor starts it again and the app creates a new database. Then the open-file limit,
# the proxy pool (search-resync.py) and, when a count is given, the worker count (set-search-workers.sh, the
# owner's unchanged value) are put back. Lost with the old file: the task history and the proxy failure counts.
#
#   search-db-fresh.sh [worker count] [--dry]
# Called by vf-search-guard.py after two runs in a row with that damage; can also be run by hand.
set -euo pipefail
C=aufsetzen-vidforge
W=/opt/aufsetzen/claude-watch
D=/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/engines/search
T=/root/search-db-repair-auto/$(date -u +%Y%m%dT%H%M%SZ)
PAT="[u]vicorn app.main:app --host 127.0.0.1 --port 8093"
N=""; DRY=""
for a in "$@"; do
  case "$a" in
    --dry) DRY=1 ;;
    *[!0-9]*) echo "unknown argument: $a"; exit 2 ;;
    *) N=$a ;;
  esac
done
stamp() { date -u +%H:%M:%SZ; }
CID=$(docker inspect -f '{{.Id}}' $C)
HP=""
for p in $(pgrep -f "$PAT" || true); do
  if grep -q "$CID" /proc/$p/cgroup 2>/dev/null; then HP=$p; fi
done
[ -n "$HP" ] || { echo "search app pid not found in $C"; exit 1; }
if head -c 15 $D/db.sqlite | grep -q "SQLite format 3"; then echo "db header is a normal SQLite header: nothing to do"; exit 1; fi
head -c 7 $D/db.sqlite | grep -q "HTTP/1[.]" || { echo "db header is not the known damage: stop"; exit 1; }
echo "$(stamp) search app host pid $HP | db $(stat -c '%s bytes owner %u:%g' $D/db.sqlite) | workers to restore: ${N:-none given}"
if [ -n "$DRY" ]; then echo "dry run: nothing changed"; exit 0; fi
mkdir -p "$T"
kill -STOP $HP
trap 'kill -CONT $HP 2>/dev/null || true' EXIT
for x in "" -wal -shm; do
  if [ -f "$D/db.sqlite$x" ]; then mv "$D/db.sqlite$x" "$T/db.sqlite$x"; fi
done
kill -KILL $HP
trap - EXIT
echo "$(stamp) damaged db moved to $T, search app ended"
NEW=""
for i in $(seq 1 120); do
  NEW=$(pgrep -f "$PAT" | head -1 || true)
  if [ -n "$NEW" ] && [ "$NEW" != "$HP" ]; then break; fi
  sleep 0.5
done
if [ -z "$NEW" ] || [ "$NEW" = "$HP" ]; then echo "$(stamp) NO new search app process after 60 s"; exit 3; fi
if grep -q "$CID" /proc/$NEW/cgroup 2>/dev/null; then prlimit --nofile=65536:524288 --pid "$NEW" || true; fi
UP=""
for i in $(seq 1 180); do
  if [ "$(docker exec $C curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8093/health 2>/dev/null || true)" = "200" ]; then UP=1; break; fi
  CUR=$(pgrep -f "$PAT" | head -1 || true)
  if [ -n "$CUR" ] && [ "$CUR" != "$NEW" ]; then NEW=$CUR; prlimit --nofile=65536:524288 --pid "$NEW" || true; echo "$(stamp) pid changed to $NEW"; fi
  sleep 1
done
if [ -z "$UP" ]; then
  echo "$(stamp) NO /health after 180 s"
  docker logs --since 4m $C 2>&1 | grep "\[search\]" | grep -v " INFO" | tail -15 | cut -c1-260
  exit 3
fi
echo "$(date -u +%FT%TZ) search db fresh (damaged file in $T), host pid $HP -> $NEW" >> /var/log/vf-search-nofile.log
echo "$(stamp) /health 200, host pid $HP -> $NEW, nofile $(grep 'open files' /proc/$NEW/limits | awk '{print $4}')"
PROXIES=$(timeout 150 python3 $W/search-resync.py 2>&1 | tail -1 | cut -c1-120 || true)
echo "$(stamp) proxies: $PROXIES"
WORKERS="not sent (no count given)"
if [ -n "$N" ]; then WORKERS=$($W/set-search-workers.sh "$N" 2>&1 | grep -E "^(OK|FAILED)" | tail -1 | cut -c1-100 || true); fi
echo "$(stamp) new db in place, old one kept in $T | proxies: $PROXIES | workers: ${WORKERS:-no answer}"
