#!/bin/bash
# Sets the image-search worker count (general.providerLimitOverrides.search) through the app's own
# settings handler. Every other limit is sent back unchanged. No login, no direct database write.
#   set-search-workers.sh <count> [--dry]
set -uo pipefail
N="${1:?usage: set-search-workers.sh <count> [--dry]}"
DRY="${2:-}"
case "$N" in *[!0-9]*) echo "count must be a whole number"; exit 2;; esac
if [ "$N" -lt 1 ] || [ "$N" -gt 64 ]; then echo "count outside 1-64"; exit 2; fi
C=aufsetzen-vidforge
LOG=/var/log/vf-search-nofile.log
stamp() { date -u +%FT%TZ; }
cd /opt/aufsetzen/claude-watch || exit 2
BODY=$(python3 - "$N" <<'PY'
import json, sqlite3, sys
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro", uri=True, timeout=5)
row = db.execute("select value_json from app_settings where key = 'general'").fetchone()
limits = (json.loads(row[0]) if row else {}).get("providerLimitOverrides")
if not isinstance(limits, dict) or not limits:
    sys.exit("no providerLimitOverrides in the settings")
sys.stderr.write("setting before: search %s (%d limits in the object)\n" % (limits.get("search"), len(limits)))
print(json.dumps({"providerLimitOverrides": dict(limits, search=int(sys.argv[1]))}))
PY
)
if [ -z "$BODY" ]; then echo "could not read the current limits, nothing sent"; exit 3; fi
echo "health before: $(docker exec $C curl -s -m 5 http://127.0.0.1:8093/health | cut -c1-200)"
if [ "$DRY" = "--dry" ]; then echo "dry run: would send search=$N"; exit 0; fi
OUT=$(rp/set-route-run.sh general "$BODY" 2>&1 | tail -1)
VERDICT=$(printf '%s' "$OUT" | python3 -c '
import json, sys
want = int(sys.argv[1])
try:
    data = json.loads(sys.stdin.read())
    if isinstance(data, str):
        data = json.loads(data)
except ValueError:
    print("FAILED: handler answer not readable")
    sys.exit(0)
now = (data.get("now") or {}).get("providerLimitOverrides") or {}
good = bool(data.get("ok")) and now.get("search") == want
print("%s: handler ok %s, http %s, error %s, search now %s" % ("OK" if good else "FAILED", data.get("ok"), data.get("httpStatus"),
      data.get("error") or data.get("thrown") or data.get("nextError"), now.get("search")))' "$N")
echo "$VERDICT"
sleep 4
H=$(docker exec $C curl -s -m 5 http://127.0.0.1:8093/health | cut -c1-200)
echo "health after: $H"
echo "$(stamp) search workers -> $N through the settings handler | $VERDICT | $H" >> $LOG
case "$VERDICT" in OK*) exit 0;; *) exit 1;; esac
