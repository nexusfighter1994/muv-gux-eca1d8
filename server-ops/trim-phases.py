"""trim-phases.py (2026-12-21): where the wall time of an FFlow trim goes. Runs inside the vidforge container, read-only.
Reads the job hashes in redis (created/started/completed) and prints only statistics, no urls."""
import collections, datetime, json, re, socket, statistics as S, sys, time


class R:
    def __init__(s): s.f = socket.create_connection(("127.0.0.1", 6379), 5).makefile("rwb")
    def rd(s):
        l = s.f.readline(); k, v = l[:1], l[1:-2]
        if k == b"$": return None if v == b"-1" else s.f.read(int(v) + 2)[:-2]
        if k == b"*": return [s.rd() for _ in range(int(v))]
        if k == b":": return int(v)
        return v
    def send(s, *a):
        s.f.write(b"*%d\r\n" % len(a)); [s.f.write(b"$%d\r\n%s\r\n" % (len(x), x)) for x in (str(y).encode() for y in a)]
    def __call__(s, *a): s.send(*a); s.f.flush(); return s.rd()
    def many(s, cmds):
        [s.send(*c) for c in cmds]; s.f.flush(); return [s.rd() for _ in cmds]


def ts(v):
    if not v: return None
    v = v.decode()
    try: return float(v)
    except ValueError: pass
    try:
        d = datetime.datetime.fromisoformat(v.replace("Z", "+00:00"))
        return (d if d.tzinfo else d.replace(tzinfo=datetime.timezone.utc)).timestamp()
    except ValueError: return None


r = R(); cur, keys, t0 = b"0", [], time.time()
while time.time() - t0 < 25:
    cur, ks = r("SCAN", cur.decode(), "MATCH", "job:*", "COUNT", 1000); keys += ks
    if cur == b"0": break
jobs = []
for i in range(0, len(keys), 500):
    for h in r.many([("HMGET", k.decode(), "output_url", "status", "created_at", "started_at", "completed_at", "current_step") for k in keys[i:i + 500]]):
        if isinstance(h, list): jobs.append(h)
if "--fields" in sys.argv: print("fields:", sorted(x.decode() for x in r("HKEYS", keys[0].decode())))
now = time.time(); by = collections.defaultdict(list)
for op, st, c, s, d, w in jobs:
    c, s, d = ts(c), ts(s), ts(d)
    if st == b"completed" and c and s and d and now - d < 1800: by[("home " if b"vfhome-" in (op or b"") else "server ") + re.sub(r"[^a-z_/-].*", "", "/".join((op or b"").decode().split("outputs/")[-1].split("/")[:2]))].append((s - c, d - s, d))
q = lambda v, p: sorted(v)[min(len(v) - 1, int(len(v) * p))]
print(len(keys), "job keys,", sum(map(len, by.values())), "completed in 30 min")
for op, v in sorted(by.items(), key=lambda x: -len(x[1]))[:8]:
    a, b = [x[0] for x in v], [x[1] for x in v]
    print("%-28s n %5d | wait for worker: avg %.1f p50 %.1f p90 %.1f s | worker: avg %.1f p50 %.1f p90 %.1f s" % (op, len(v), S.mean(a), q(a, .5), q(a, .9), S.mean(b), q(b, .5), q(b, .9)))
