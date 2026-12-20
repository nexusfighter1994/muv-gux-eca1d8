#!/usr/bin/env python3
# vf-thumb-autofix v1 (2026-12-20, owner: "Schau das bei vidforge nie die thumbnails vergessen werden die muessen irgendwie
# immer generiert werden manchmal werden die vergessen die sind aber wichtig!")
# The pipeline marks the step "thumbnails" as done even when it made 0-2 of 3 thumbnails (15.-19.12.: 9 videos; 6x the
# reference-analysis LLM failed - Surplus image legs exhausted + Kie 410 -, 1x Openlux timeout, 1x reference 404, 1x 2 of 3).
# It never retries them. This runs from cron every 10 min: every completed video (last DAYS days) that asked for
# thumbnails and has fewer than 3 gets the app's own regeneration (POST /api/jobs/<id>/thumbnails/regenerate: same
# intake, title, reference and directions; full new set, the partial set stays under "Earlier thumbnail sets").
# At most MAX_RUNNING at once, MAX_TRIES per video, RETRY_MIN between tries. A video still short after MAX_TRIES is
# listed in the state as "gaveUp" (vf-round.py reports it). Log: /var/log/vf-thumb-autofix.log
# Off: touch /opt/aufsetzen/claude-watch/vf-thumb-autofix.off
# v2 (owner 20.12.: "Mit weniger als 3 keinen neuen satz sondern nur das fehlende nachgenerieren"): no app regeneration any
# more; globalThis.__vfThumbTopUp.start(id) (thumbnail-always-v2, bundle hook thumbnail-topup-v1) adds only the missing ones,
# the existing thumbnails stay. Called through rp/thumbnail-topup-hot-20261220.mjs (start/status/stats, Runtime.evaluate).
import json, os, sqlite3, subprocess, sys, time

W = "/opt/aufsetzen/claude-watch"
DB = "file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro"
LOG = "/var/log/vf-thumb-autofix.log"
STATE = W + "/vf-thumb-autofix.state.json"
OFF = W + "/vf-thumb-autofix.off"
DAYS, MAX_RUNNING, MAX_TRIES, RETRY_MIN, MIN_AGE_MIN, WANT = 14, 2, 4, 30, 3, 3
DRY = "--dry" in sys.argv


def log(msg):
    line = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + " " + msg
    if DRY:
        print(line)
        return
    with open(LOG, "a") as f:
        f.write(line + "\n")


def count(raw):
    try:
        v = json.loads(raw or "[]")
        return len(v) if isinstance(v, list) else 0
    except Exception:
        return 0


def wants_thumbs(payload):
    try:
        p = json.loads(payload or "{}")
    except Exception:
        return True
    g = p.get("generateThumbnail", True)
    return str(g).lower() not in ("false", "0", "no", "off", "none")


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts))


def short_videos(db, now):
    rows = db.execute(
        "select q.id, q.completed_at, q.payload_json, p.thumbnails_json from queue_jobs q join pipeline_jobs p on p.job_id=q.id "
        "where q.status='completed' and p.stage='completed' and q.completed_at >= ? and q.completed_at <= ?",
        (iso(now - DAYS * 86400), iso(now - MIN_AGE_MIN * 60))).fetchall()
    return [(j, ca, count(t)) for j, ca, pl, t in rows if wants_thumbs(pl) and count(t) < WANT]


TOPUP = W + "/rp/thumbnail-topup-hot-20261220.mjs"


def topup(cmd, jid=""):
    r = subprocess.run(f"docker exec -i aufsetzen-vidforge node --input-type=module - {cmd} {jid} < {TOPUP}",
                       shell=True, capture_output=True, text=True, timeout=120)
    out = (r.stdout or r.stderr).strip().splitlines() or [""]
    try:
        return json.loads(out[-1])
    except Exception:
        return out[-1][:200]


def main():
    if os.path.exists(OFF):
        return
    now = time.time()
    st = json.load(open(STATE)) if os.path.exists(STATE) else {}
    jobs = st.setdefault("jobs", {})
    db = sqlite3.connect(DB, uri=True, timeout=30)
    regen = {j: (s, req) for j, s, req in db.execute("select job_id, status, requested_at from thumbnail_regenerations")}
    running = [j for j, (s, _) in regen.items() if s in ("queued", "running")]
    tu = topup("stats")
    if not isinstance(tu, dict):
        log(f"top-up not available: {tu}")
        return
    running += [k for k, s, _ in tu.get("runs", []) if s == "running"]  # 8-char ids
    tuinfo = {k: (s, x) for k, s, x in tu.get("runs", [])}
    short = short_videos(db, now)
    shortids = {j for j, _, _ in short}
    # videos that are complete again: note the success once
    for j in list(jobs):
        if j not in shortids and j not in running and j[:8] not in running:
            if not jobs[j].get("done"):
                log(f"{j[:8]} now has {WANT}+ thumbnails after {jobs[j].get('tries', 0)} try(s)")
            jobs[j]["done"] = True
    free = MAX_RUNNING - len(running)
    for j, ca, n in sorted(short, key=lambda x: x[1] or "", reverse=True):
        if j in running or j[:8] in running:
            continue
        s = jobs.setdefault(j, {"tries": 0, "first": int(now), "have": n})
        s["have"] = n
        s.pop("done", None)
        wait = RETRY_MIN * 60
        if s["tries"] >= MAX_TRIES:
            if not s.get("gaveUp"):
                s["gaveUp"] = int(now)
                log(f"{j[:8]} still {n} of {WANT} thumbnails after {MAX_TRIES} regenerations - now once a day (see events, step thumbnails)")
            wait = 86400  # keep trying daily (e.g. after an API start the no-reference safety net also covers regenerations)
        if now - s.get("last", 0) < wait or free <= 0:
            continue
        if DRY:
            log(f"DRY {j[:8]} completed {ca} with {n} thumbnail(s) -> would top up (try {s['tries'] + 1})")
            free -= 1
            continue
        prev = tuinfo.get(j[:8])
        if prev and prev[0] == "failed":
            log(f"{j[:8]} previous top-up failed: {str(prev[1])[:160]}")
        out = topup("start", j)
        s["tries"] += 1
        s["last"] = int(now)
        log(f"{j[:8]} completed {ca[:16]} with {n} thumbnail(s) -> top-up try {s['tries']}: {out}")
        if isinstance(out, dict) and out.get("status") == "started":
            free -= 1
    # forget old entries
    for j in [j for j, s in jobs.items() if now - s.get("first", now) > (DAYS + 2) * 86400]:
        del jobs[j]
    st["at"] = int(now)
    st["short"] = len(short)
    st["gaveUp"] = sorted(j[:8] for j, s in jobs.items() if s.get("gaveUp") and not s.get("done"))
    if not DRY:
        with open(STATE + ".tmp", "w") as f:
            json.dump(st, f)
        os.replace(STATE + ".tmp", STATE)


if __name__ == "__main__":
    main()
