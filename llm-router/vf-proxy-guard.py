#!/usr/bin/env python3
"""Owner 13.12.2026: "sollte wirklich abfallen auf zb 10 healthy proxys dann muessen wir vidforge fuer 1h pausieren! auch wenn wir
dadurch segmente verlieren!" Counts ClipVault's healthy proxies once a minute (read only, same rule as its Proxies page, only
active proxies of active groups; fresh proxies without any request count as healthy too). CHECKS counts in a row at or below THRESHOLD -> HOLD_MIN minutes without new ClipVault work
(runtime/vf-proxy-hold.json, read by node/proxy-hold.cjs). Between two holds VidForge runs at least MIN_RUN_MIN minutes.
Usage: vf-proxy-guard.py [run] | status | hold [minutes] | release.  Log /var/log/vf-proxy-guard.log"""
import collections, datetime, json, os, sqlite3, sys, time
R = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"; KNOB = R + "vf-proxy-hold.json"; CFG = "/opt/aufsetzen/claude-watch/vf-proxy-guard.json"
DB = "file:/var/lib/docker/volumes/aufsetzen-apps_clipvault-data/_data/app.db?mode=ro"; LOG = "/var/log/vf-proxy-guard.log"
DEF = {"enabled": True, "threshold": 10, "holdMin": 60, "checks": 3, "minRunMin": 30}
iso = lambda t: datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
def ts(v):
    try: return float(v) if isinstance(v, (int, float)) else datetime.datetime.fromisoformat(str(v).replace("Z", "+00:00")).replace(tzinfo=datetime.timezone.utc).timestamp()
    except Exception: return 0.0
def cfg():
    try: return {**DEF, **json.load(open(CFG))}
    except Exception: return dict(DEF)
def log(m):
    with open(LOG, "a") as f: f.write(iso(time.time()) + " " + m + "\n")
def rate(s, f, streak):   # frontend/src/lib/proxy.js classifyHealth
    t = s + f
    if not t: return "unknown"
    if streak >= 3 or (t >= 20 and f / t > .25): return "unhealthy"
    return "degraded" if t >= 20 and f / t > .10 else "healthy"
def count(now=None, db=DB):
    now = now or time.time(); c = sqlite3.connect(db, uri=True, timeout=30)
    try:
        rest = {p for p, r in c.execute("select proxy_id,ready_at from proxy_cooldowns") if ts(r) > now}; n = collections.Counter()
        for i, s, f, k, o in c.execute("select p.id,p.success_count,p.failure_count,p.consecutive_failures,p.recent_outcomes from proxies p left join proxy_groups g on g.id=p.group_id where p.is_active=1 and coalesce(g.is_active,1)=1"):
            o = o or ""; n["resting" if i in rest else rate(o.count("S"), o.count("F"), len(o) - len(o.rstrip("F"))) if o else rate(s or 0, f or 0, k or 0)] += 1
        return n
    finally: c.close()
usable = lambda n: n["healthy"] + n["unknown"]
def knob():
    try: return json.load(open(KNOB))
    except Exception: return {}
def holding(now): k = knob(); return k.get("enabled") is not False and ts(k.get("until")) > now and ts(k.get("since")) <= now + 60
def write(d):
    ref = os.stat(R + "vf-freepi.json"); t = KNOB + ".next"; json.dump(d, open(t, "w"), indent=1); os.chown(t, ref.st_uid, ref.st_gid); os.chmod(t, ref.st_mode & 0o777); os.replace(t, KNOB)
def hold(minutes, why): now = time.time(); write({"enabled": True, "since": iso(now), "until": iso(now + min(120, minutes) * 60), "reason": why}); log("HOLD %d min: %s" % (minutes, why))
def decide(low, ended, now, c):   # -> hold now?
    return bool(c["enabled"]) and low >= c["checks"] and now - ended >= c["minRunMin"] * 60
def run():
    low = 0; last = 0.0; was = False; ended = 0.0; log("guard start " + json.dumps(cfg()))
    while True:
        try:
            now = time.time(); c = cfg(); n = count(now); h = holding(now)
            if was and not h: ended = now; low = 0; log("hold over, healthy %d resting %d" % (usable(n), n["resting"]))
            was = h
            if not h:
                low = low + 1 if sum(n.values()) and usable(n) <= c["threshold"] else 0
                if decide(low, ended, now, c): hold(c["holdMin"], "nur noch %d gesunde Proxys" % usable(n)); was = True; low = 0
            if now - last >= 300 or low: last = now; log("healthy %d (fresh %d) degraded %d unhealthy %d resting %d%s%s" % (usable(n), n["unknown"], n["degraded"], n["unhealthy"], n["resting"], " | low %d" % low if low else "", " | HOLD" if h else ""))
        except Exception as e: log("error " + str(e)[:160])
        time.sleep(60)
if __name__ == "__main__":
    a = sys.argv[1:] or ["run"]
    if a[0] == "run": run()
    elif a[0] == "hold": hold(int(a[1]) if len(a) > 1 else 60, "von Hand"); print(json.dumps(knob()))
    elif a[0] == "release": write({"enabled": False}); log("released by hand"); print("released")
    else: n = count(); print("gesund %d (davon neu %d), schwach %d, schlecht %d, in Pause %d | Grenze %d | %s" % (usable(n), n["unknown"], n["degraded"], n["unhealthy"], n["resting"], cfg()["threshold"], "STOPP bis " + str(knob().get("until")) if holding(time.time()) else "kein Stopp"))
