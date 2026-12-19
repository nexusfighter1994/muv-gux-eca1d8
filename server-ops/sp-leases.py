#!/usr/bin/env python3
# Read-only: which proxies did the image tasks of the last N minutes run through, and how do those
# proxies stand in the health columns. Prints counts only, never a proxy url.
import datetime
import sqlite3
import sys
from urllib.parse import urlsplit

minutes = int(sys.argv[1]) if len(sys.argv) > 1 else 40
path = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/engines/search/db.sqlite"
db = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=5)
db.row_factory = sqlite3.Row
now = datetime.datetime.now(datetime.UTC)
since = (now - datetime.timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%S")


def keys(url):
    """Every form a lease may be shown as: the url, the url without credentials, host:port."""
    out = {url}
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        port = parts.port
        out.add(f"{host}:{port}")
        out.add(f"{parts.scheme}://{host}:{port}")
    except ValueError:
        pass
    return out


proxies = {}
for row in db.execute("select url, consecutive_failures cf, success_count sc, failure_count fc, last_ok_at, last_failure_at from proxies where is_active = 1"):
    for key in keys(row["url"]):
        proxies[key] = row

rows = db.execute(
    "select proxy_used, status, successful_count s, attempted_count a, started_at, completed_at from tasks "
    "where task_type = 'image_search' and started_at >= ? and proxy_used is not null", (since,)).fetchall()
shape = None
buckets = {}
unknown = 0
for row in rows:
    used = row["proxy_used"]
    if shape is None and used:
        # Show the shape of the value with every letter and digit masked.
        shape = "".join("a" if ch.isalpha() else "9" if ch.isdigit() else ch for ch in used)[:60]
    proxy = proxies.get(used)
    if proxy is None:
        for key in keys(used) if "://" in used else {used}:
            proxy = proxies.get(key)
            if proxy is not None:
                break
    if proxy is None:
        unknown += 1
        continue
    streak = proxy["cf"]
    bucket = "dead (>= 3 failures in a row)" if streak >= 3 else "1-2 failures in a row" if streak >= 1 else "healthy"
    entry = buckets.setdefault(bucket, {"tasks": 0, "with_images": 0, "images": 0, "attempts": 0, "proxies": set()})
    entry["tasks"] += 1
    entry["with_images"] += 1 if row["s"] > 0 else 0
    entry["images"] += row["s"]
    entry["attempts"] += row["a"]
    entry["proxies"].add(proxy["url"])
print(f"image tasks started in the last {minutes} min with a lease: {len(rows)}; lease value shape: {shape}; not matched to a proxy: {unknown}")
for bucket, entry in sorted(buckets.items()):
    print(f"  {bucket}: tasks {entry['tasks']}, with images {entry['with_images']}, images {entry['images']}, download attempts {entry['attempts']}, distinct proxies {len(entry['proxies'])}")

# How the use counts are spread: the pool hands out the least-used free proxy first.
dead = [r for r in db.execute("select success_count + failure_count u, failure_count fc, success_count sc from proxies where is_active = 1 and consecutive_failures >= 3")]
good = [r for r in db.execute("select success_count + failure_count u from proxies where is_active = 1 and consecutive_failures < 3")]
du = sorted(r["u"] for r in dead)
gu = sorted(r["u"] for r in good)
if du and gu:
    print(f"use counts dead proxies: min {du[0]}, median {du[len(du)//2]}, max {du[-1]}; healthy: min {gu[0]}, median {gu[len(gu)//2]}, max {gu[-1]}")
    print(f"dead proxies that never worked: {sum(1 for r in dead if r['sc'] == 0)} of {len(dead)}; healthy proxies with fewer uses than the most-used dead one: {sum(1 for u in gu if u < du[-1])}")
last_ok = db.execute("select max(last_ok_at) from proxies").fetchone()[0]
print("last proxy success in the db:", last_ok, "| last failure:", db.execute("select max(last_failure_at) from proxies").fetchone()[0])
by_hour = db.execute("select substr(last_failure_at,1,13) h, count(*) from proxies where is_active = 1 and consecutive_failures >= 3 group by h order by h desc limit 6").fetchall()
print("dead proxies by hour of last failure:", [tuple(r) for r in by_hour])
