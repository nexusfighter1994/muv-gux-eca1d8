#!/usr/bin/env python3
"""vf-segment-rate.py (2026-12-21, owner: "ui overlay ... mit den segmenten pro minute", "Ja bau ein").
Cron, once a minute on the host: counts finished segments and writes runtime/vf-segments.json (atomic). The UI script
ui/vf-segment-rate.js reads it as /vf-segments.json (symlink in the public folder), so the API does no work for it.
Read-only on the database. Holds nothing but numbers."""
import json, os, sqlite3, sys, time

D = os.environ.get("VF_DATA", "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data")
OUT = os.environ.get("VF_SEGMENTS_OUT", D + "/runtime/vf-segments.json")


def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t))


def rates(times, now):
    """times = completed_at strings; per-minute rates of the last 10 min, the 10 min before, 30 min, and 12 x 10 min."""
    t = sorted(x[:19] for x in times)
    n = lambda a, b: sum(iso(now - a * 60) <= x < iso(now - b * 60) for x in t)
    return {"at": int(now), "m10": round(n(10, 0) / 10, 1), "prev10": round(n(20, 10) / 10, 1), "m30": round(n(30, 0) / 30, 1),
            "hist": [round(n(10 * (k + 1), 10 * k) / 10, 1) for k in range(11, -1, -1)]}


def main():
    now = time.time()
    db = sqlite3.connect("file:%s/vidforge.db?mode=ro" % D, uri=True, timeout=20)
    cut = iso(now - 7200)
    # By video over the (chunk_id, status) index: 0.08 s. A scan of the newest 60,000 rowids took 13 s with a cold cache.
    jobs = [r[0] for r in db.execute("select id from queue_jobs where status not in ('completed', 'failed', 'canceled', 'queued') "
                                     "or (status in ('completed', 'failed', 'canceled') and updated_at >= ?)", (cut,))]
    rows = [r[0] for job in jobs for r in db.execute(
        "select s.completed_at from chunks c join segments s on s.chunk_id = c.id where c.job_id = ? and s.status = 'succeeded' "
        "and s.completed_at >= ?", (job, cut))]
    body = json.dumps(rates(rows, now))
    tmp = OUT + ".next"
    with open(tmp, "w") as f:
        f.write(body)
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)
    if "-v" in sys.argv:
        print(body, "%.2f s" % (time.time() - now))


if __name__ == "__main__":
    main()
