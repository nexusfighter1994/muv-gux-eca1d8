#!/bin/bash
# 2026-12-02: retry the AvatarForge jobs that failed with "The free image route failed or is unavailable, and this video's
# paid fallback budget is used up" once the free cli-proxy image route is back (its daily limit resets ~07:57Z).
# Uses AvatarForge's own retry handler in-process (rp/af-retry.js via rp/ev.mjs); no login, no DB write by this script.
# Owner context: "Die was gefailt sind auch neu retryn aber mit avatar 3!" (01.12.) - snapshots of these jobs are avatar_3.
cd /opt/aufsetzen/claude-watch || exit 1
LOG=/var/log/af-retry-budget.log
IDS=$(timeout 60 python3 - <<'PY'
import sqlite3, json
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_ai-avatar-data/_data/avatarforge.db?mode=ro", uri=True, timeout=20)
ids = [r[0] for r in db.execute("select id from queue_jobs where status = 'failed' and error like 'The free image route failed%'")]
print(json.dumps(ids))
PY
)
n=$(printf %s "$IDS" | grep -o '"' | wc -l); n=$((n / 2))
echo "$(date -u +%FT%TZ) image-budget failures to retry: $n" >> "$LOG"
[ "$n" -gt 0 ] || exit 0
sed "s/__IDS__/$IDS/" rp/af-retry.js > /tmp/af-retry-budget-run.js
out=$(docker exec -i aufsetzen-ai-avatar-api timeout 300 node --input-type=module - "$(base64 -w0 /tmp/af-retry-budget-run.js)" < rp/ev.mjs 2>&1 | tail -1 | cut -c1-300)
sleep 60
after=$(timeout 60 python3 - <<'PY'
import sqlite3
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_ai-avatar-data/_data/avatarforge.db?mode=ro", uri=True, timeout=20)
print(db.execute("select status, count(*) from queue_jobs group by status").fetchall())
PY
)
echo "$(date -u +%FT%TZ) retry called ($out); queue now $after" >> "$LOG"
