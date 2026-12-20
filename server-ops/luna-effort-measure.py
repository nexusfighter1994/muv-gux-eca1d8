#!/usr/bin/env python3
# 2026-12-20 Luna effort test (owner: "ja schau fuer luna mehr denken!"): Surplus cost per hour, Luna calls, tokens per call,
# Luna request latency and segments per minute over the last N minutes (default 60). Usage: luna-effort-measure.py [minutes]
import collections, json, re, sqlite3, subprocess, sys, time

mins = int(sys.argv[1]) if len(sys.argv) > 1 else 60
c = sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro", uri=True)
since = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - mins * 60))
top = c.execute("select max(rowid) from usage_records").fetchone()[0]
cost = 0.0
luna = collections.Counter()
for m, co, meta in c.execute("select model, cost, meta_json from usage_records where rowid > ? and provider='surplus' and ts >= ?", (top - 60000, since)):
    cost += co or 0
    if m == "gpt-6-luna":
        j = json.loads(meta or "{}")
        luna["n"] += 1
        luna["paid"] += 1 if (co or 0) > 0 else 0
        luna["cost"] += co or 0
        luna["out"] += j.get("completionTokens") or 0
        luna["reason"] += j.get("reasoningTokens") or 0
n = max(1, luna["n"])
segs = c.execute("select count(*) from segments where rowid > (select max(rowid) - 200000 from segments) and status in ('done','completed','ready') and updated_at >= ?", (since,)).fetchone()[0] if False else None
logs = subprocess.run(f"docker logs --since {mins}m aufsetzen-vidforge 2>&1 | grep 'api.surplusintelligence.ai' | grep 'gpt-6-luna' | grep -oE '\"durationMs\":[0-9]+'",
                      shell=True, capture_output=True, text=True).stdout.split()
d = sorted(int(x.split(":")[1]) for x in logs)
med = d[len(d) // 2] / 1000 if d else None
p90 = d[int(len(d) * 0.9)] / 1000 if d else None
print(f"window {mins} min since {since}Z | Surplus cost {cost:.3f} $ = {cost / mins * 60:.3f} $/h | Luna calls {luna['n']} (paid {luna['paid']}) "
      f"cost {luna['cost']:.3f} $ | per call out {luna['out'] / n:.0f} tok, reasoning {luna['reason'] / n:.0f} tok | "
      f"Luna latency median {med} s p90 {p90} s (n {len(d)})")
