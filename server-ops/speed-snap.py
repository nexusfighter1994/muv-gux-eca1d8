#!/usr/bin/env python3
"""speed-snap.py [minutes=10] [minutes_back=0] (2026-12-21): one comparable picture of a time window for before/after checks.
Segments per minute, Home offloads, ffmpeg steps (wait/run), scene detections, camera clips. Read-only, ~2 s."""
import collections, json, sqlite3, sys, time
D = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/"
N = float(sys.argv[1]) if len(sys.argv) > 1 else 10; BACK = float(sys.argv[2]) if len(sys.argv) > 2 else 0
b = time.time() - BACK * 60; a = b - N * 60; iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t))
q = lambda v, p: sorted(v)[min(len(v) - 1, int(len(v) * p))] if v else 0
av = lambda v: sum(v) / max(1, len(v))
def log(name, mb=8):
    out = []
    try:
        with open(D + "runtime/" + name, "rb") as h:
            h.seek(0, 2); n = h.tell(); h.seek(max(0, n - mb * 1000000)); h.readline()
            for l in h:
                try: out.append(json.loads(l))
                except ValueError: pass
    except OSError: pass
    return out
db = sqlite3.connect("file:" + D + "vidforge.db?mode=ro", uri=True, timeout=20)
jobs = [r[0] for r in db.execute("select id from queue_jobs where status not in ('completed','failed','canceled','queued') or (status in ('completed','failed','canceled') and updated_at>=?)", (iso(a),))]
seg = collections.Counter(r[0] for j in jobs for r in db.execute("select s.type from chunks c join segments s on s.chunk_id=c.id where c.job_id=? and s.status='succeeded' and s.completed_at>=? and s.completed_at<?", (j, iso(a), iso(b))))
print("%s-%s Z | Segmente %.1f/min %s" % (iso(a)[11:16], iso(b)[11:16], sum(seg.values()) / N, dict(seg.most_common(5))))
x = [r for r in log("vf-home-offload-timing.jsonl") if a <= r.get("t", 0) < b and not r.get("job")]; ok = [r for r in x if r.get("result") == "ok"]
print("Home ok %.1f/min (gpu %d %%) | Platz warten %.1f, rechnen %.1f, gesamt %.1f s | besetzt %d, andere %s" % (len(ok) / N, 100 * sum(r.get("lane") == "gpu" for r in ok) / max(1, len(ok)), av([r.get("submit") or 0 for r in ok]), av([r.get("render") or 0 for r in ok]), av([r.get("total") or 0 for r in ok]), sum(r.get("result") == "home 503 busy" for r in x), dict(collections.Counter(str(r.get("result"))[:40] for r in x if r.get("result") not in ("ok", "home 503 busy")).most_common(3))))
s = [r for r in log("home-scenes-cli.jsonl", 3) if a <= r["at"] < b]; c = [r for r in log("home-camera-cli.jsonl", 3) if a <= r["at"] < b]
print("Szenen Home %d, abgelehnt %d | Kamera %d ok %d nein" % (sum(r["offloaded"] for r in s), sum(not r["offloaded"] for r in s), sum(bool(r.get("offloaded")) for r in c), sum(not r.get("offloaded") for r in c)))
top = db.execute("select max(rowid) from provider_call_timings").fetchone()[0]; g = collections.defaultdict(list)
for op, st, w, r, rk in db.execute("select operation,segment_type,queue_seconds,wall_seconds,resource_key from provider_call_timings where rowid>? and resource_key in ('ffmpeg','ffmpegSmall','fflowComposition','render','siglip') and completed_at>=? and completed_at<? and outcome='succeeded'", (top - int(3000 * (N + BACK)) - 8000, iso(a), iso(b))): g[op if not op.startswith("segment-render") else rk[:6] + " " + op[15:]].append((w or 0, r or 0))
for k, v in sorted(g.items(), key=lambda z: -sum(y[1] for y in z[1]))[:11]: print("  %-28s n%4d  warten p50 %5.0f p90 %5.0f | laufen p50 %5.1f | %5.0f Platz-min" % (k[:28], len(v), q([y[0] for y in v], .5), q([y[0] for y in v], .9), q([y[1] for y in v], .5), sum(y[1] for y in v) / 60))
