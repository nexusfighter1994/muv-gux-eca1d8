#!/usr/bin/env python3
# Read-only: how the image search does since a point in time (default: the last 10 minutes).
#   sp-after.py 06:40:50      since that UTC time today
#   sp-after.py 15            the last 15 minutes
# Prints counts only, never a proxy url.
import datetime
import sqlite3
import sys

path = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/engines/search/db.sqlite"
db = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=5)
db.row_factory = sqlite3.Row
now = datetime.datetime.now(datetime.UTC)
arg = sys.argv[1] if len(sys.argv) > 1 else "10"
if ":" in arg:
    since = now.strftime("%Y-%m-%dT") + arg
else:
    since = (now - datetime.timedelta(minutes=int(arg))).strftime("%Y-%m-%dT%H:%M:%S")
minutes = max((now - datetime.datetime.fromisoformat(since).replace(tzinfo=datetime.UTC)).total_seconds() / 60, 0.01)
print(f"now {now:%H:%M:%S}Z, since {since[11:]}Z ({minutes:.1f} min)")

done = db.execute(
    "select status, count(*) n, sum(successful_count > 0) good, sum(successful_count) images, sum(attempted_count) attempts, "
    "avg((julianday(completed_at) - julianday(started_at)) * 86400) secs "
    "from tasks where task_type = 'image_search' and completed_at >= ? and started_at is not null group by status", (since,)).fetchall()
for row in done:
    print(f"  {row['status']}: {row['n']} ({row['n'] / minutes:.1f}/min), with images {row['good']}, images {row['images']}, download attempts {row['attempts']}, avg run {row['secs'] or 0:.0f} s")
never_started = db.execute("select status, count(*) from tasks where task_type = 'image_search' and completed_at >= ? and started_at is null group by status", (since,)).fetchall()
if never_started:
    print("  ended without ever starting:", [tuple(r) for r in never_started])
print("  created:", db.execute("select count(*) from tasks where task_type = 'image_search' and created_at >= ?", (since,)).fetchone()[0],
      "| waiting now:", [tuple(r) for r in db.execute("select status, count(*) from tasks where status in ('queued', 'processing') group by status")])
oldest = db.execute("select min(created_at) from tasks where status = 'queued'").fetchone()[0]
if oldest:
    age = (now - datetime.datetime.fromisoformat(oldest.replace("Z", "+00:00"))).total_seconds()
    print(f"  oldest waiting task: {age:.0f} s old")
for row in db.execute("select substr(coalesce(error_message, '(none)'), 1, 120) e, status, count(*) n from tasks where task_type = 'image_search' and completed_at >= ? "
                      "group by e, status order by n desc limit 8", (since,)):
    print(f"  message [{row['status']}] x{row['n']}: {row['e']}")
busy = db.execute("select attempted_count a, successful_count s, (julianday('now') - julianday(started_at)) * 86400 secs from tasks where status = 'processing'").fetchall()
if busy:
    stuck = [r for r in busy if r["secs"] and r["secs"] > 120 and r["s"] == 0]
    print(f"  in work: {len(busy)}, of these over 120 s without an image: {len(stuck)}, longest {max((r['secs'] or 0) for r in busy):.0f} s, most attempts {max(r['a'] for r in busy)}")
ok = db.execute("select count(*) from proxies where last_ok_at >= ?", (since,)).fetchone()[0]
bad = db.execute("select count(*) from proxies where last_failure_at >= ?", (since,)).fetchone()[0]
dead_err = db.execute("select count(*) from proxies where last_failure_at >= ? and last_error like 'proxy answered%'", (since,)).fetchone()[0]
print(f"  proxies: {ok} delivered, {bad} marked failed ({dead_err} of them by the dead-proxy check); "
      f"streak >= 3 now: {db.execute('select count(*) from proxies where is_active = 1 and consecutive_failures >= 3').fetchone()[0]}")
engines = db.execute("select source_engine, count(*) n from images group by source_engine order by n desc limit 6").fetchall()
print("  images now in the store by engine:", [tuple(r) for r in engines])
