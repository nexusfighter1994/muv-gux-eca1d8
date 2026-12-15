#!/usr/bin/env python3
# 2026-11-29: safety net for the shorter RAM-gate window (vf-real-headroom.json recentMs 60000 -> 15000 -> 5000,
# owner: "home ist nicht voll ausgelastet ... GO"). Runs every minute from cron. If real MemAvailable is below
# LOW_MB on two runs in a row, or the kernel logged an OOM kill in the last 3 minutes, it sets recentMs back to
# 60000 and logs it. It never lowers the value. Log: /var/log/vf-recent-guard.log  State: /var/lib/vf-recent-guard.json
import json, os, subprocess, time
KNOB = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-real-headroom.json"
STATE = "/var/lib/vf-recent-guard.json"
LOG = "/var/log/vf-recent-guard.log"
LOW_MB = 9000
SAFE_MS = 60000


def log(msg):
    with open(LOG, "a") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + " " + msg + "\n")


def avail_mb():
    for line in open("/proc/meminfo"):
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) // 1024
    return -1


try:
    state = json.load(open(STATE))
except Exception:
    state = {"low": 0}
mb = avail_mb()
try:
    oom = int(subprocess.run("journalctl -k --since '-3 min' 2>/dev/null | grep -c 'Out of memory'", shell=True, capture_output=True, text=True, timeout=20).stdout.strip() or 0)
except Exception:
    oom = 0
state["low"] = state.get("low", 0) + 1 if 0 <= mb < LOW_MB else 0
try:
    knob = json.load(open(KNOB))
except Exception as e:
    log(f"knob unreadable: {e}"); raise SystemExit(0)
cur = knob.get("recentMs")
if (state["low"] >= 2 or oom > 0) and isinstance(cur, (int, float)) and cur < SAFE_MS:
    st = os.stat(KNOB)
    knob["recentMs"] = SAFE_MS
    knob["_note_guard"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + f" vf-recent-guard: recentMs {cur} -> {SAFE_MS} (MemAvailable {mb} MB, low runs {state['low']}, kernel OOM {oom})"
    tmp = KNOB + ".guard.tmp"
    json.dump(knob, open(tmp, "w"), ensure_ascii=False, indent=2)
    os.chown(tmp, st.st_uid, st.st_gid); os.chmod(tmp, st.st_mode & 0o777); os.replace(tmp, KNOB)
    log(f"REVERTED recentMs {cur} -> {SAFE_MS}: MemAvailable {mb} MB, low runs {state['low']}, kernel OOM {oom}")
    state["low"] = 0
elif mb < LOW_MB + 3000:
    log(f"watch: MemAvailable {mb} MB, recentMs {cur}, low runs {state['low']}")
json.dump(state, open(STATE, "w"))
