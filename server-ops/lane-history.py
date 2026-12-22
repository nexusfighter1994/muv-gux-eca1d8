#!/usr/bin/env python3
"""lane-history.py [hours] [bucket minutes] (2026-12-21): per time bucket the finished segments and, for every lane, the mean number of
running / waiting calls (from provider_call_timings), so a dip can be blamed on a full lane or on missing work. Read only."""
import collections, datetime as dt, sqlite3, sys, time
D = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/"
H = float(sys.argv[1]) if len(sys.argv) > 1 else 3
B = int(float(sys.argv[2]) * 60) if len(sys.argv) > 2 else 600
now = time.time(); t0 = (int(now - H * 3600) // B) * B; n = int((now - t0) // B)
iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t))
P = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
db = sqlite3.connect("file:" + D + "vidforge.db?mode=ro", uri=True, timeout=20)
top = db.execute("select max(rowid) from provider_call_timings").fetchone()[0]
run = collections.defaultdict(lambda: [0.0] * n); wait = collections.defaultdict(lambda: [0.0] * n)
def add(a, s, e):
    for i in range(max(0, int((s - t0) // B)), min(n, int((e - t0) // B) + 1)):
        lo = t0 + i * B; a[i] += max(0, min(e, lo + B) - max(s, lo)) / B
for rk, q, w, s, c, o in db.execute("select resource_key,queue_seconds,wall_seconds,started_at,completed_at,outcome from provider_call_timings where rowid>? and (completed_at>=? or outcome='running')", (top - 400000, iso(t0))):
    if not s: continue
    a = P(s); e = P(c) if c else now
    # started_at is when the call began to run; the wait lies before it
    add(run[rk], a, e); add(wait[rk], a - (q or 0), a)
seg = [collections.Counter() for _ in range(n)]
for ty, c in db.execute("select type,completed_at from segments where status='succeeded' and completed_at>=?", (iso(t0),)):
    i = int((P(c) - t0) // B)
    if 0 <= i < n: seg[i][ty] += 1
vid = [0] * n
for a, b in db.execute("select min(s.created_at), max(coalesce(s.completed_at,'9')) from chunks c join segments s on s.chunk_id=c.id join queue_jobs j on j.id=c.job_id where j.started_at>=? group by c.job_id", (iso(t0 - 86400),)):
    x = P(a); y = now if b.startswith("9") else P(b)
    for i in range(n):
        m = t0 + (i + .5) * B
        vid[i] += x <= m <= y
L = [k for k in ("ffmpeg", "home-ffmpeg", "render", "frameshift", "siglip", "clipvault_search", "clipvault", "vision", "llm", "tts") if k in run]
print("andere:", {k: round(sum(v) / n, 1) for k, v in run.items() if k not in L and sum(v) / n > .2})
print("Zeit   Segm/min (video/bild/anim) Videos | " + " | ".join("%-13s" % k[:13] for k in L) + "   (laufend/wartend)")
for i in range(n):
    s = seg[i]
    print(time.strftime("%H:%M", time.gmtime(t0 + i * B)), " %5.1f  (%3d/%3d/%3d)  %2d     | " % (sum(s.values()) / (B / 60), s["b_roll_video"], s["b_roll_image"], s["custom_animation"], vid[i]) + " | ".join("%5.1f/%-7.0f" % (run[k][i], wait[k][i]) for k in L))
