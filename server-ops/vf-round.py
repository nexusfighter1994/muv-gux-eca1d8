#!/usr/bin/env python3
"""One compact VidForge round (owner 12.12.2026: segment check + routing savings without burning tokens). Read-only, no inspector.
Prints about 5 short lines; details only for real problems ("PROBLEM ..."). State of the last round: /root/mc/vf-round-state.json.
Usage: vf-round.py [minutes since last look, default: since the last round, max 180]"""
import sqlite3, json, os, re, sys, time, calendar, subprocess, collections
import builtins
LINES = []
def print(x):                                      # every line also goes to /var/log/vf-round.log (own record, no notes needed)
    LINES.append(str(x)); builtins.print(x)
V = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data"; RT = V + "/runtime"; ST = "/root/mc/vf-round-state.json"
C, F = "aufsetzen-vidforge", "deepseek-v4.1-flash"; now = time.time(); prob = []
def sh(c, t=20):
    try: return subprocess.run(c, shell=True, capture_output=True, text=True, timeout=t).stdout.strip()
    except Exception: return ""
def load(p, d=None):
    try: return json.load(open(p))
    except Exception: return d
iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)); ep = lambda s: calendar.timegm(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S")); hm = lambda s: s[11:16]
state = load(ST, {}) or {}
mins = float(sys.argv[1]) if len(sys.argv) > 1 else min(180, max(10, (now - state.get("at", now - 3600)) / 60)); since = now - mins * 60
db = sqlite3.connect("file:%s/vidforge.db?mode=ro" % V, uri=True, timeout=20); top = lambda t: db.execute("select max(rowid) from %s" % t).fetchone()[0] or 0

# 1 segments and videos
rows = db.execute("select type, completed_at from segments where rowid > ? and status='succeeded' and completed_at >= ?", (top("segments") - 60000, iso(since))).fetchall()
w30 = min(30, mins); n30 = sum(ep(c) >= now - w30 * 60 for _, c in rows) * 30 / w30; n10 = sum(ep(c) >= now - 600 for _, c in rows) / 10; kinds = collections.Counter(t for t, _ in rows)
jobs = db.execute("select id, status, updated_at from queue_jobs where status in ('completed','failed') and updated_at >= ? order by updated_at", (iso(since),)).fetchall()
done = [j[:8] + " " + hm(u) for j, s, u in jobs if s == "completed"]; failed = [j[:8] + " " + hm(u) for j, s, u in jobs if s == "failed"]
run = [r[0] for r in db.execute("select id from queue_jobs where status='running'")]
opened, last = collections.Counter(), collections.defaultdict(str); started = {}; openj = collections.Counter()
for cid, t, s, c, a in db.execute("select chunk_id, type, status, completed_at, started_at from segments where rowid > ?", (top("segments") - 60000,)):
    j = cid[:36]
    if j not in run: continue
    if s != "succeeded": opened[t] += 1; openj[j] += 1; started.setdefault(j, a or "")
    elif (c or "") > last[j]: last[j] = c
print("SEGMENTE %.1f/min (letzte 30 min %.1f, letzte 10 min %.1f) | B-Roll %d, Animationen %d, Rest %d | offen: B-Roll %d, Animationen %d" % (len(rows) / mins, n30 / 30, n10, kinds["b_roll_video"] + kinds["b_roll_image"], kinds["custom_animation"],
      len(rows) - kinds["b_roll_video"] - kinds["b_roll_image"] - kinds["custom_animation"], opened["b_roll_video"] + opened["b_roll_image"], opened["custom_animation"]))
print("FERTIG %s | laufend %d, wartend %d" % (", ".join(x + "Z" for x in done) or "keins", len(run), db.execute("select count(*) from queue_jobs where status='queued'").fetchone()[0]))
if n30 / 30 < 5 and n10 < 5: prob.append("Durchsatz unter 5/min")
if failed: prob.append("fehlgeschlagen: " + ", ".join(failed))
# Owner 16.12.2026 ("Ja mach das immer von selbst wenn dir sowas auffaellt"): a running video with open segments and no
# finished segment for over 2 h waits behind the videos closest to the end -> pin it (runtime/vf-job-pin.json, job-pin-v1:
# first in its phase). Pins of finished videos go away. At most 4 pins. Still stalled 2 h after its pin = PROBLEM.
# Only a real round (no argument) writes the file; "vf-round.py <min>" just shows what it would do.
stall = sorted((last[j], j) for j in started if last[j] and now - ep(last[j]) > 7200 and openj[j] > 0)
PIN = RT + "/vf-job-pin.json"; pinf = load(PIN, {}) or {}; pins = [p for p in pinf.get("jobs", []) if isinstance(p, str)]
pat = dict(pinf.get("_pinnedAt") or {})
gone = {r[0] for r in db.execute("select id from queue_jobs where status in ('completed','failed','cancelled') and id in (%s)" % ",".join("?" * len(pins)), pins)} if pins else set()
keep = [p for p in pins if p not in gone]; added = []
for l, j in stall:
    if j in keep:
        if now - ep(pat.setdefault(j, iso(now))) > 7200: prob.append("%s trotz Vorziehen ohne fertiges Segment seit %s" % (j[:8], hm(l)))
    elif len(keep) < 4: keep.append(j); pat[j] = iso(now); added.append("%s (seit %s ohne Segment)" % (j[:8], hm(l)))
    else: prob.append("%s ohne fertiges Segment seit %s (schon 4 Videos vorgezogen)" % (j[:8], hm(l)))
removed = [p[:8] for p in pins if p not in keep]; pat = {k: v for k, v in pat.items() if k in keep}
if added or removed:
    print("VORGEZOGEN " + (", ".join(added) or "-") + (" | fertig, Pin entfernt: " + ", ".join(removed) if removed else ""))
if len(sys.argv) < 2 and (added or removed or pat != (pinf.get("_pinnedAt") or {})):
    pinf["jobs"] = keep; pinf["_pinnedAt"] = pat; tmp = PIN + ".tmp"
    json.dump(pinf, open(tmp, "w")); os.chown(tmp, 10001, 10001); os.chmod(tmp, 0o644); os.replace(tmp, PIN)

# 2 health
hc = sh("docker inspect -f '{{.State.Health.Status}}' " + C); t = sh("curl -s -m 15 -o /dev/null -w '%{http_code} %{time_total}' http://127.0.0.1:1006/api/health", 20).split()
pid = sh("pgrep -f '[n]ode.real --max-old-space-size=14336.*dist/index.mjs' | head -1"); rss = int(sh("awk '/VmRSS/{print $2}' /proc/%s/status" % pid) or 0) / 1048576 if pid else 0
up = float(sh("ps -o etimes= -p %s" % pid) or 0) / 3600 if pid else 0; avail = int(sh("awk '/MemAvailable/{print $2}' /proc/meminfo") or 0) / 1048576; st = os.statvfs(V); disk = st.f_bavail * st.f_frsize / 1e9
oom = int(sh("journalctl -k --since '-%d min' | grep -c 'Out of memory'" % int(mins + 5)) or 0); load1 = os.getloadavg()[0]; credit = load(RT + "/vf-vultr-credit.json", {}) or {}
cr = next((credit[k] for k in ("remaining", "remainingUsd", "remaining_usd", "credit") if isinstance(credit.get(k), (int, float))), None)
print("SERVER %s, API %.1f GB nach %.0f h, RAM frei %.0f GB, Platte %.0f GB, Last %.0f%s" % ("ok" if hc == "healthy" and t[:1] == ["200"] else "PRUEFEN", rss, up, avail, disk, load1, ", Vultr %.2f $" % cr if cr is not None else ""))
if hc != "healthy" or t[:1] != ["200"]: prob.append("API %s, health %s" % (hc or "?", " ".join(t) or "keine Antwort"))
elif float(t[1]) > 8: prob.append("API antwortet langsam (%s s)" % t[1])
if rss > 13: prob.append("API-Speicher %.1f GB" % rss)
if avail < 8: prob.append("RAM knapp: %.1f GB frei" % avail)
if disk < 150: prob.append("Platte nur %.0f GB frei" % disk)
if oom: prob.append("%d Kernel-OOM" % oom)
if cr is not None and cr < 5: prob.append("Vultr-Guthaben %.2f $" % cr)
home = sh("curl -s -m 8 -o /dev/null -w '%{http_code}' http://10.0.3.1:18191/health") or "000"
if home == "000": prob.append("Home-Tunnel 18191 antwortet nicht")
g = sh("python3 /opt/aufsetzen/claude-watch/vf-search-guard.py --report 2>/dev/null | head -1")
if "ALERT" in g: prob.append("Bildsuche: " + g.split("state:")[-1].strip()[:90])

# 3 routing: paid vs "flash only" on the two scorer steps, same 20 minutes
S = ("brollSegmentScorerFrames", "imageScorerCliProxy"); b = collections.defaultdict(list); total = 0.0; npaid = 0
for m, c, meta, ts in db.execute("select model, cost, meta_json, ts from usage_records where rowid > ? and provider='surplus' and cost > 0 and ts >= ?", (top("usage_records") - int(6000 * mins / 10 + 20000), iso(since))):
    total += c; npaid += 1; k = re.search(r'"kind":\s*"(\w+)"', meta or "")
    if k and k.group(1) in S: b[k.group(1), int(ep(ts) // 1200)].append((m, c))
paid = would = 0.0; n = other = 0
for k in S:
    fl = [c for (s, _), v in b.items() if s == k for m, c in v if m == F]; mean = sum(fl) / len(fl) if len(fl) >= 5 else None
    for (s, _), v in b.items():
        if s != k: continue
        f = [c for m, c in v if m == F]; ref = sum(f) / len(f) if len(f) >= 5 else mean
        for m, c in v: n += 1; paid += c; would += c if m == F or ref is None else ref; other += m != F
rs, old = load(RT + "/vf-llm-router-stats.json", {}) or {}, state.get("router") or {}
same = old.get("since") == rs.get("since"); d = lambda k: (rs.get(k) or 0) - ((old.get(k) or 0) if same else 0)
bad = sum(v.get("fail", 0) for v in (rs.get("byAsk") or {}).values()); badd = bad - (old.get("bad") or 0 if same else 0)
plan = load(RT + "/vf-llm-router.json", {}) or {}; age = now - (plan.get("at") or 0) / 1000; sav = state.get("saved", 0.0) + (would - paid if len(sys.argv) < 2 else 0)
print("ROUTING %s | %d Bildbewertungen, %.0f %% nicht Flash | gespart %.2f $ (%.0f %%), gesamt seit Start %.2f $ | alle Surplus-Kosten %.2f $/h | direkt bedient %.0f %%, schlechte Antworten %d" % (
      "ok" if age < 60 and plan.get("enabled") else "STEHT", n, 100 * other / max(1, n), would - paid, 100 * (1 - paid / would) if would else 0, sav, total / mins * 60, min(100, 100 * d("served") / max(1, d("runs"))), badd))
if age > 60: prob.append("Preiswaechter steht seit %.0f s (alte Modell-Kette laeuft)" % age)
elif plan.get("enabled") and not plan.get("market"): prob.append("Preiswaechter liest keine Marktpreise (Plan leer, alte Modell-Kette laeuft)")  # 17.12.: Surplus text change hid this 41 h
if d("runs") > 50 and badd > .25 * d("runs"): prob.append("Routing: viele schlechte Antworten (%d von %d)" % (badd, d("runs")))

# free answers (Freepi, Numes ...): answers of the Surplus chain without any charge (owner 12.12.: use the free providers)
nall = db.execute("select count(*) from provider_attempts where rowid > ? and provider='surplus' and outcome='succeeded' and ts >= ?", (top("provider_attempts") - int(9000 * mins / 10 + 30000), iso(since))).fetchone()[0]
print("GRATIS %.0f %% der KI-Antworten (%d von %d)" % (100 * max(0, nall - npaid) / max(1, nall), max(0, nall - npaid), nall))

# real bill (owner 14.12.: "Surplus kosten stimmen nicht"): credit on the Surplus account now and at the last round, whole account
try:
    import urllib.request as _u
    _k = open("/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/surplus-fifth-key").read().strip()
    _m = json.loads(_u.urlopen(_u.Request("https://api.surplusintelligence.ai/v1/buyer/me", headers={"Authorization": "Bearer " + _k, "User-Agent": "api-client/1.0"}), timeout=30).read().decode())
    _c = int(_m["credit_balance_usdc"]) / 1e6; _sf = "/root/mc/vf-surplus-credit.json"
    try: _o = json.load(open(_sf))
    except Exception: _o = {}
    _h = (now - _o.get("at", now)) / 3600; _d = _o.get("credit", _c) - _c
    print("ABRECHNUNG Surplus-Guthaben %.2f $" % _c + (" | aufgeladen" if _d < 0 else " | echt abgebucht %.2f $ in %.0f min = %.2f $/h" % (_d, _h * 60, _d / _h) if _h > .05 else ""))
    if len(sys.argv) < 2: json.dump({"at": now, "credit": _c}, open(_sf, "w"))
except Exception as _e: print("ABRECHNUNG nicht lesbar: %s" % type(_e).__name__)
# 4 files changed since the last round (Codex or me)
ch = sh("docker exec %s find /app/server/dist/vf-custom -newermt @%d -type f \\( -name '*.cjs' -o -name '*.mjs' -o -name '*.js' \\) -printf '%%f '" % (C, int(since)))
if ch: print("GEAENDERT " + " ".join(sorted(set(ch.split()))[:12]))
if n30 / 30 < 10:                                  # slow: show where the work queues up ("18/18 q586" = full, 586 waiting)
    lanes = sh("cd /opt/aufsetzen/claude-watch && ./vf-night.sh | sed -n 3p", 60)
    if lanes: print("SPUREN " + lanes.replace("lanes: ", "")[:190])
# 5 fallbacks + API log warnings since the last round vs before (owner 16.12.2026: "Check auch immer die logs ob was extrem oft fallbackt und so")
try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import fallback_check
    _fl, _fp = fallback_check.run(db, now, mins, save=len(sys.argv) < 2); print(_fl); prob += _fp
except Exception as _e: print("FALLBACKS nicht lesbar: %s" % type(_e).__name__)
# 6 thumbnails (owner 20.12.2026: "die thumbnails ... muessen irgendwie immer generiert werden"): vf-thumb-autofix.py (cron)
# regenerates finished videos with < 3; report what it did since the last round and what is still short after 3 h
try:
    _ts = json.load(open("/opt/aufsetzen/claude-watch/vf-thumb-autofix.state.json"))
    _lf = "/var/log/vf-thumb-autofix.log"
    _cut = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(since))
    _lg = [l for l in open(_lf) if l[:20] >= _cut] if os.path.exists(_lf) else []
    _ok = [l.split()[1] for l in _lg if " now has " in l]
    _go = [l.split()[1] for l in _lg if "regenerate try" in l or "top-up try" in l]
    _old = [r[0][:8] for r in db.execute(
        "select q.id from queue_jobs q join pipeline_jobs p on p.job_id=q.id where q.status='completed' and q.completed_at >= ? "
        "and q.completed_at <= ? and json_array_length(coalesce(p.thumbnails_json,'[]')) < 3 "
        "and lower(coalesce(json_extract(q.payload_json,'$.generateThumbnail'),'true')) not in ('0','false')",
        (iso(now - 14 * 86400), iso(now - 3 * 3600)))]
    if _ok or _go or _old or _ts.get("gaveUp"):
        print("THUMBNAILS nachgereicht %s | neu angestossen %d | fehlen noch (>3 h): %s" % (",".join(_ok) or "-", len(_go), ",".join(_old) or "-"))
    if _ts.get("gaveUp"):
        prob.append("Thumbnails fehlen trotz 4 Versuchen: " + ",".join(_ts["gaveUp"]))
    if now - _ts.get("at", 0) > 1800:
        prob.append("vf-thumb-autofix laeuft nicht (Cron)")
except Exception as _e:
    print("THUMBNAILS nicht lesbar: %s" % type(_e).__name__)
# 7 videos the no-card guard paused (owner rule "statt Textkarte pausieren") and that are still paused (21.12.2026: I missed one
# for 5 h). Do not just resume: a video resumed from saved work can flood SigLIP (vf-siglip-recovery-flood).
try:
    _nc = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-no-card.jsonl"
    _held = {}
    for _l in open(_nc) if os.path.exists(_nc) else []:
        try: _r = json.loads(_l); _held[_r["job"]] = _r
        except Exception: pass
    for _j, _r in _held.items():
        _st = db.execute("select status from queue_jobs where id=?", (_j,)).fetchone()
        if _st and _st[0] in ("paused", "pausing"):
            prob.append("pausiert durch Textkarten-Regel: %s seit %sZ (Chunk %s Segment %s)" % (_j[:8], hm(_r["at"]), _r.get("chunk"), _r.get("segment")))
except Exception as _e: prob.append("Textkarten-Pausen nicht lesbar: %s" % type(_e).__name__)
print("PROBLEM " + " ; ".join(prob) if prob else "PROBLEME keine")
if len(sys.argv) < 2:
    rs.pop("byAsk", None); rs["bad"] = bad
    os.makedirs(os.path.dirname(ST), exist_ok=True); json.dump({"at": now, "saved": sav, "router": rs}, open(ST, "w"))
    with open("/var/log/vf-round.log", "a") as f: f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)) + " " + " | ".join(LINES) + "\n")
