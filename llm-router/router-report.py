#!/usr/bin/env python3
"""Before/after numbers for the live price routing. Usage: router-report.py <from minutes ago> <to minutes ago> [label]. Read-only."""
import sqlite3, json, sys, collections, statistics as st
a, b = float(sys.argv[1]), float(sys.argv[2]); W = a - b
db = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro", uri=True)
T = lambda m: "strftime('%%Y-%%m-%%dT%%H:%%M:%%S','now','-%d seconds')" % int(m * 60)
mp = db.execute("select max(rowid) from provider_attempts").fetchone()[0]; mu = db.execute("select max(rowid) from usage_records").fetchone()[0]; ms = db.execute("select max(rowid) from segments").fetchone()[0]
ok, bad, dur, wasted = collections.Counter(), collections.Counter(), collections.defaultdict(list), 0.0
SC = ("brollSegmentScorerFrames", "imageScorerCliProxy"); g = lambda s: s if s in SC else "text/other"
for s, m, o, d in db.execute("select step, model, outcome, duration_ms from provider_attempts where rowid > ? and provider='surplus' and ts >= %s and ts < %s" % (T(a), T(b)), (mp - 1500000,)):
    if o == "succeeded": ok[g(s), m] += 1; dur[g(s), m].append((d or 0) / 1000)
    else: bad[g(s)] += 1; wasted += (d or 0) / 60000
cost, n = collections.Counter(), collections.Counter()
for m, c, meta in db.execute("select model, cost, meta_json from usage_records where rowid > ? and provider='surplus' and cost > 0 and ts >= %s and ts < %s" % (T(a), T(b)), (mu - 900000,)):
    j = json.loads(meta or "{}"); k = g(j.get("kind")); cost[k, m] += c; n[k, m] += 1
seg = db.execute("select count(*) from segments where rowid > ? and status='succeeded' and completed_at >= %s and completed_at < %s" % (T(a), T(b)), (ms - 60000,)).fetchone()[0]
print("== %s: %.0f min | %.1f segments/min | Surplus %.3f $ (%.2f $/h) | failed requests %d, %.0f min waited" % (sys.argv[3] if len(sys.argv) > 3 else "window", W, seg / W, sum(cost.values()), sum(cost.values()) / W * 60, sum(bad.values()), wasted))
for k in SC + ("text/other",):
    o = sum(v for (x, m), v in ok.items() if x == k); c = sum(v for (x, m), v in cost.items() if x == k); cn = sum(v for (x, m), v in n.items() if x == k)
    print("  %-26s ok %5d (%.1f/min)  %4.0f u$/call  misses per answer %.1f  | %s" % (k, o, o / W, 1e6 * c / max(1, cn), bad[k] / max(1, o),
          ", ".join("%s %d (%.0f u$, %.0f s)" % (m.replace("deepseek-v4.1-", ""), v, 1e6 * cost[k, m] / max(1, n[k, m]), st.median(dur[k, m])) for (x, m), v in ok.most_common() if x == k)))
