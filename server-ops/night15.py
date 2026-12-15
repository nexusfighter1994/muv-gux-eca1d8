#!/usr/bin/env python3
"""Compact 15-minute check for the night watch (owner 14.12.2026: "alle 15 min ... die ganze nacht ABER SAUBER, api muss flott bleiben").
Read-only, one plain evaluate. Prints numbers, then lines starting with ACHTUNG for anything that needs a look."""
import sqlite3, json, subprocess, time, datetime as D, re, os
RT = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/"; C = "aufsetzen-vidforge"; W = []
v = sqlite3.connect("file:" + RT + "vidforge.db?mode=ro", uri=True, timeout=60); now = D.datetime.now(D.timezone.utc); iso = lambda m: (now - D.timedelta(minutes=m)).strftime("%Y-%m-%dT%H:%M:%S")
sh = lambda c, t=40: subprocess.run(c, shell=True, capture_output=True, text=True, timeout=t).stdout.strip()
seg = {m: v.execute("select count(*) from segments where status='succeeded' and completed_at>=?", (iso(m),)).fetchone()[0] / m for m in (5, 15, 60)}
jobs = dict(v.execute("select status,count(*) from queue_jobs group by 1").fetchall())
fin = [(a[:8], b[11:16]) for a, b in v.execute("select id,completed_at from queue_jobs where status='completed' and completed_at>=? order by completed_at", (iso(16),))]
bad = [(a[:8], (e or "")[:140]) for a, e in v.execute("select id,error from queue_jobs where status='failed'")]
print(now.strftime("%H:%M:%SZ"), "| Segmente/min 5: %.1f  15: %.1f  60: %.1f" % (seg[5], seg[15], seg[60]), "| laufend", jobs.get("running", 0), "wartend", jobs.get("queued", 0), "fehlgeschlagen", jobs.get("failed", 0), "| fertig", fin)
h = [sh("docker exec %s curl -s -o /dev/null -w '%%{time_total}' -m 12 http://127.0.0.1:8000/api/health" % C) for _ in range(3)]; hf = [float(x or 99) for x in h]
mon = [json.loads(x) for x in open(RT + "runtime/vf-api-mon.log") if x.strip()][-2:] if os.path.exists(RT + "runtime/vf-api-mon.log") else []
for m in mon: print("API %s: RSS %d MB, Heap %d (alt %d, gross %d), volle GCs %d = %.0f s, junge %.0f s, Schleife %.0f %% belegt, Verzug p50 %.0f p99 %.0f max %.0f ms" % (m["t"][11:16], m["rss"], m["heapUsed"], m["old"], m["lo"], m["fullGc"], m["fullGcS"], m["youngGcS"], m["busy"], m["lagP50"], m["lagP99"], m["lagMax"]))
print("API-Antwort", " ".join("%.2f" % x for x in hf), "s |", sh("docker inspect -f '{{.State.Health.Status}} {{.State.Health.FailingStreak}}' " + C))
try:
    expr = open("/opt/aufsetzen/claude-watch/rp/night15.js").read(); import base64
    q = json.loads(sh("docker exec %s timeout 30 /usr/local/bin/node.real /tmp/ev.mjs '%s'" % (C, base64.b64encode(expr.encode()).decode()), 45))
    while isinstance(q, str) or "lanes" not in q: q = json.loads(q) if isinstance(q, str) else q.get("result", q.get("value"))
    print("Spuren aktiv/wartend:", " ".join("%s %d/%d" % (k, a, b) for k, (a, b) in q["lanes"].items())); s = q["sig"]; print("Bildpruefung: Home %s, OCR %s aktiv, warten OCR %s + Rang %s, in Rettung %s von %s | Umleitung %s | Home-Plaetze %s" % (s["homeActive"], s["ocrActive"], s["ocrQueued"], s["gpuQueued"], s["recovering"], s["totalCapacity"], json.dumps(q["hap"]), json.dumps(q["home"])))
    if s["recovering"] > 35: W.append("Rettungsstau bei der Bildpruefung: %d von %d Plaetzen" % (s["recovering"], s["totalCapacity"]))
    if s["ocrQueued"] > 250: W.append("OCR-Schlange %d" % s["ocrQueued"])
    if not q["hap"].get("v"): W.append("home-away-pod laeuft nicht (Neustart der API? dann aus Platte pruefen)")
    if not q["sweep"]: W.append("SQL-Aufraeumer laeuft nicht")
    L = q["lanes"]
except Exception as e: W.append("API-Innenwerte nicht lesbar: %s" % str(e)[:120]); L = {}
g = v.execute("select max(id) from provider_call_timings").fetchone()[0]
print("letzte 15 min:", " | ".join("%s %d ok %d Fehler %.0fs w%.0f" % r for r in v.execute("select provider,sum(outcome='succeeded'),sum(outcome<>'succeeded'),avg(wall_seconds),avg(queue_seconds) from provider_call_timings where id>? and completed_at>=? and provider in ('ffmpeg','render','clipvault','clipvault_search','siglip','llm','vision','search','image','tts') group by 1", (g - 60000, iso(15)))))
mem = int(re.search(r"MemAvailable:\s+(\d+)", open("/proc/meminfo").read()).group(1)) / 1048576; df = sh("df -BG --output=avail /var/lib/docker | tail -1").strip()
try: tun = sh("bash /opt/aufsetzen/claude-watch/vf-tunnels.sh 2>/dev/null | tail -1", 150)
except subprocess.TimeoutExpired: tun = "tunnels bad: ? (Probe ueber 150 s)"
ocrf = int(sh("docker logs --since 15m %s 2>&1 | grep -c 'OCR request failed'" % C, 60) or 0); blk = re.findall(r"main loop blocked for ([0-9.]+) s", sh("docker logs --since 15m %s 2>&1 | grep 'main loop blocked'" % C, 60))
cpu = sh("docker stats --no-stream --format '{{.Name}} {{.CPUPerc}}' | grep -E 'vidforge|clipvault' | tr '\n' ' '"); print("Server: frei %.0f GB RAM, Platte %s, Last %s | %s| Tunnel %s | OCR uebersprungen %d | API-Stillstaende %s" % (mem, df, open("/proc/loadavg").read().split()[0], cpu, tun, ocrf, blk[-6:]))
if max(hf) > 5: W.append("API antwortet langsam: %s" % hf)
if blk and max(map(float, blk)) > 10: W.append("API stand %s s still" % max(map(float, blk)))
if mon and mon[-1]["fullGcS"] + mon[-1]["youngGcS"] > 150: W.append("API verbringt %.0f %% mit Aufraeumen" % ((mon[-1]["fullGcS"] + mon[-1]["youngGcS"]) / 6))
if mon and (now - D.datetime.fromisoformat(mon[-1]["t"].replace("Z", "+00:00"))).total_seconds() > 1500: W.append("API-Messreihe steht")
if seg[15] < 5: W.append("Durchsatz niedrig: %.1f/min" % seg[15])
if "bad: 0" not in tun: W.append("Home-Verbindungen: " + tun)
if bad: W.append("fehlgeschlagene Videos: %s" % bad[:5])
if mem < 8: W.append("wenig RAM frei: %.0f GB" % mem)
if jobs.get("running", 0) < 9 and jobs.get("queued", 0) > 0: W.append("nur %d Videos laufen" % jobs.get("running", 0))
if not sh("systemctl is-active vf-llm-router").startswith("active"): W.append("LLM-Router laeuft nicht")
# 15.12.2026 (owner: fixes must survive restarts): any fix missing in the running API, its bundle or on disk
try:
    fx = sh("python3 /opt/aufsetzen/claude-watch/fixes-check.py", 150)
    if fx.startswith("FIX FEHLT") or fx.startswith("FIX-PRUEFUNG"): W.append(fx[:340])
except Exception as e: W.append("Fix-Pruefung abgebrochen: %s" % type(e).__name__)
for w in W: print("ACHTUNG", w)
if not W: print("ALLES OK")
open("/var/log/vf-night15.log", "a").write(json.dumps({"t": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "seg": seg, "health": hf, "lanes": L, "mem": round(mem, 1), "warn": W}) + "\n")
