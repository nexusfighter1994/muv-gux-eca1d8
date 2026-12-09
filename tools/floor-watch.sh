#!/bin/bash
# 2026-12-02 ~08:45Z, owner: "Ja lockern das die videos fetig werden können". Three nearly finished videos (19d90b6b 265/267,
# 68e563b3 279/283, 04297909 427/432) waited since ~05:00Z for RAM: "Waiting for free memory (RAM) ... needs about 1.5 GB".
# Sets floorMb 9216 -> 8192 in the RAM gate settings (= hardFloorMb, like renderFloorMb since 01.12.) and watches the server
# for 20 minutes, one line per minute. It puts the old file back by itself when: MemAvailable < 6144 MB in two samples in a
# row, memory PSI "full" avg10 > 2, a new kernel OOM line, or the API health check fails 5 times in a row.
#   floor-watch.sh [minutes=20]      log: /var/log/vf-floor-watch.log
set -u
MIN=${1:-20}
W=/opt/aufsetzen/claude-watch
F=/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-real-headroom.json
DB="file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro"
B=$W/backups/vf-real-headroom.json.before-floor-20261202
LOG=/var/log/vf-floor-watch.log
stamp() { date -u +%H:%M:%SZ; }
say() { echo "$(stamp) $*" | tee -a $LOG; }
mkdir -p $W/backups
[ -e "$B" ] || cp -p "$F" "$B"
python3 - "$F" <<'PY'
import json, os, sys
path = sys.argv[1]
d = json.load(open(path))
d["floorMb"] = 8192
d["_note_floor_20261202"] = ("2026-12-02 ~08:45Z owner: 'Ja lockern das die videos fetig werden können' (19d90b6b, 68e563b3, "
    "04297909 waited since ~05:00Z for RAM a few segments before the end). floorMb 9216 -> 8192 (= hardFloorMb). Watched 20 min by "
    "claude-watch/floor-watch.sh with automatic revert; backup backups/vf-real-headroom.json.before-floor-20261202.")
tmp = path + ".tmp"
with open(tmp, "w") as fh:
    json.dump(d, fh, indent=2)
os.chown(tmp, 10001, 10001)
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
say "floorMb 8192 set (renderFloorMb $(python3 -c "import json;print(json.load(open('$F')).get('renderFloorMb'))"), hardFloorMb $(python3 -c "import json;print(json.load(open('$F')).get('hardFloorMb'))"))"
revert() {
  cp -p "$B" "$F.tmp" && chown 10001:10001 "$F.tmp" && chmod 644 "$F.tmp" && mv "$F.tmp" "$F"
  say "REVERTED floorMb to 9216 ($1)"
  exit 1
}
since=$(date -u +"%Y-%m-%d %H:%M:%S")
low=0; badhealth=0
for i in $(seq 1 "$MIN"); do
  sleep 60
  avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
  full=$(awk '/^full/{split($2,a,"=");print a[2]}' /proc/pressure/memory)
  oom=$(journalctl -k --since "$since UTC" 2>/dev/null | grep -c "Out of memory")
  h=$(curl -s -o /dev/null -m 15 -w "%{http_code} %{time_total}" http://127.0.0.1:1006/api/health)
  three=$(timeout 30 python3 - "$DB" <<'PY'
import sqlite3, sys, re
db = sqlite3.connect(sys.argv[1], uri=True, timeout=20)
out = []
for j in ("19d90b6b", "68e563b3", "04297909"):
    r = db.execute("select q.status, p.stage, p.stage_detail from queue_jobs q left join pipeline_jobs p on p.job_id = q.id where q.id like ?", (j + "%",)).fetchone()
    if not r: out.append(j + " ?"); continue
    m = re.search(r"(\d+)/(\d+)", r[2] or "")
    out.append(j + " " + (r[0] if r[0] != "running" else (m.group(0) if m else (r[1] or "?"))))
print(", ".join(out))
PY
)
  say "min $i | avail ${avail} MB | psi full ${full} | oom ${oom} | health ${h} | ${three}"
  if [ "$avail" -lt 6144 ]; then low=$((low + 1)); else low=0; fi
  case "$h" in 200*) badhealth=0 ;; *) badhealth=$((badhealth + 1)) ;; esac
  [ "$low" -ge 2 ] && revert "MemAvailable below 6144 MB twice"
  awk -v f="$full" 'BEGIN{exit !(f > 2)}' && revert "memory PSI full avg10 $full"
  [ "$oom" -gt 0 ] && revert "kernel OOM"
  [ "$badhealth" -ge 5 ] && revert "API health failed 5 times in a row"
done
say "watch done after $MIN min, floorMb 8192 stays"
