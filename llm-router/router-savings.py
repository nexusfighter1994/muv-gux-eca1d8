#!/usr/bin/env python3
"""What the live routing saved on the two scorer steps: every Luna/1017 call against the mean flash price of the same step in the
same 20 minutes. Usage: router-savings.py [since ISO, default 2026-12-12T13:58]. Read-only."""
import sqlite3, json, sys, collections
since = sys.argv[1] if len(sys.argv) > 1 else "2026-12-12T13:58"; F = "deepseek-v4.1-flash"
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro", uri=True)
mu = db.execute("select max(rowid) from usage_records").fetchone()[0]; g = collections.defaultdict(list)
for m, c, meta, ts in db.execute("select model, cost, meta_json, ts from usage_records where rowid > ? and provider='surplus' and cost > 0 and ts >= ?", (mu - 1500000, since)):
    k = json.loads(meta or "{}").get("kind")
    if k in ("brollSegmentScorerFrames", "imageScorerCliProxy"): g[k, ts[:14] + str(int(ts[14:16]) // 20)].append((m, c))
for k in ("brollSegmentScorerFrames", "imageScorerCliProxy"):
    allf = [c for (kk, b), v in g.items() if kk == k for m, c in v if m == F]; mean = sum(allf) / max(1, len(allf)); paid = would = n = o = 0
    for (kk, b), v in g.items():
        if kk != k: continue
        f = [c for m, c in v if m == F]; ref = sum(f) / len(f) if len(f) >= 5 else mean
        for m, c in v: n += 1; paid += c; would += c if m == F else ref; o += m != F
    print("%-26s calls %5d (%.0f %% not flash) paid %.3f $  with flash only %.3f $  saved %.0f %%" % (k, n, 100 * o / max(1, n), paid, would, 100 * (1 - paid / max(1e-9, would))))
