#!/bin/bash
# 2026-12-02 ~09:10Z, owner: "... fixe es richtig und beobachte es dann für 30 min bis alles wieder sauber ist". Read-only watch of the
# image search for b-roll pictures, one line every 5 minutes: search tasks (completed / expired / failed / waiting), b_roll_image segments
# that fell back to an AI still, the language of new image search terms (CJK or not), and the CJK-English hook counter.
#   search-watch.sh [minutes=30] [step=5]      log: /var/log/vf-search-watch.log
set -u
MIN=${1:-30}; STEP=${2:-5}
W=/opt/aufsetzen/claude-watch
LOG=/var/log/vf-search-watch.log
DB="file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro"
cd $W || exit 1
echo '(() => JSON.stringify(globalThis.__vfCjkImageQueryStats || null))()' > /tmp/sw-cjk.js
echo "$(date -u +%H:%M:%SZ) start, ${MIN} min, every ${STEP} min" >> $LOG
for i in $(seq "$STEP" "$STEP" "$MIN"); do
  sleep $((STEP * 60))
  sp=$(timeout 120 python3 sp-after.py "$STEP" 2>/dev/null | awk '/^  completed:|^  expired:|^  failed:/{printf "%s %s ", $1, $2} /waiting now/{sub(/.*waiting now: /,""); printf "waiting %s ", $0}')
  segs=$(timeout 60 python3 - "$DB" "$STEP" <<'PY'
import sqlite3, sys, re
db = sqlite3.connect(sys.argv[1], uri=True, timeout=20)
m = int(sys.argv[2])
me = db.execute("select max(id) from events").fetchone()[0]
q = "select count(*) from events where id > ? and ts > strftime('%Y-%m-%dT%H:%M:%S', 'now', ?) and message like ?"
ai = db.execute(q, (me - 100000, f"-{m} minutes", "%no usable web image%")).fetchone()[0]
ok = db.execute(q, (me - 100000, f"-{m} minutes", "%b_roll_image%")).fetchone()[0]
print(f"ai-still {ai}")
PY
)
  qlang=$(timeout 60 python3 - "$STEP" <<'PY'
import sqlite3, sys, re
p = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/engines/search/db.sqlite"
db = sqlite3.connect("file:" + p + "?mode=ro", uri=True, timeout=10)
m = int(sys.argv[1])
rows = db.execute("select query, status, coalesce(collected_count,0) from tasks where created_at > strftime('%Y-%m-%dT%H:%M:%S', 'now', ?)", (f"-{m} minutes",)).fetchall()
cjk = [r for r in rows if re.search(r'[぀-ヿ㐀-鿿가-힯]', r[0] or '')]
print(f"new search tasks {len(rows)} cjk {len(cjk)}")
PY
)
  cjkhook=$(docker exec -i aufsetzen-vidforge timeout 60 node --input-type=module - "$(base64 -w0 /tmp/sw-cjk.js)" < rp/ev.mjs 2>&1 | tail -1 | tr -d '\n' | cut -c1-120)
  guard=$(tail -1 /var/log/vf-search-guard.log | grep -o 'waiting [0-9]* (oldest [0-9]* s)')
  echo "$(date -u +%H:%M:%SZ) +${i} min | ${sp}| ${segs} | ${qlang} | guard ${guard} | hook ${cjkhook}" >> $LOG
done
echo "$(date -u +%H:%M:%SZ) watch done" >> $LOG
