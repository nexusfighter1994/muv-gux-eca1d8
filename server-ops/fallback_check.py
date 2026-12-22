#!/usr/bin/env python3
"""Fallback check for the 2-hour VidForge round (owner 16.12.2026: "Check auch immer die logs ob was extrem oft fallbackt und so").
Read-only. Counts, since the last round, the fallbacks VidForge writes to its event log (segments, web images, image AI chain,
thumbnails, ClipVault search, 3D scenes, paid spend) and the warn/error lines of the API log, compares each with the 24 h before,
and names what is extreme. Standalone: fallback_check.py [minutes, default 120] [-v] [--save = add this window to the log baseline]"""
import re, sys, time, json, sqlite3, calendar, subprocess, collections

DB = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db"; C = "aufsetzen-vidforge"
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\S*"); NUM = re.compile(r"\d+(?:[.,]\d+)?")
TS = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z?\s*")
FB = re.compile(r"(\w+) failed, rendered via fallback (\w+) \(primary error: (.*)", re.S)
KEPT = re.compile(r"\brendered \((\w+)\)")
WEB = re.compile(r"\((\w+)\): no usable web image \(No usable image found: (.{0,60})")
GEN = re.compile(r"(\S+) image generation failed; falling back to (\S+)")
SCENE = re.compile(r"(\d)D scene not used")
VIDEO = ("b_roll_video", "composite_video"); PICTURE = ("b_roll_image", "composite_image")
PATS = ("%rendered%", "%no usable web image%", "%falling back%", "%fallback route%", "%Footage search failed%",
        "%not answering searches%", "%scene not used%", "%Paid fallback spend%", "%Transitions could not%")
norm = lambda s: NUM.sub("#", ID.sub("<id>", s))
iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t))

def why(r):
    if "primary best=n/a, fallback best=n/a" in r: return "keine Kandidaten"
    if "No suitable b-roll video" in r: return "zu schwach"
    if "blank_clip" in r: return "leerer Clip"
    if "timed out" in r or "timeout" in r: return "Zeitlimit"
    if "remove-background" in r: return "Freistellen"
    if "Chart data" in r: return "Diagrammzahlen"
    if "GeoMap" in r: return "Karte"
    return norm(r)[:40].strip()

def classify(m):
    """(key, step, kind): 'fb' = a segment fell back, 'kept' = a segment rendered as planned, 'other' = another fallback"""
    x = FB.search(m)
    if x: return "%s->%s %s" % (x.group(1), x.group(2), why(x.group(3))), x.group(1), "fb"
    x = KEPT.search(m)
    if x: return None, x.group(1), "kept"
    x = WEB.search(m)
    if x:
        r = x.group(2)
        r = "zu schwach" if r.startswith("best score") else "schon gezeigt" if "already shown" in r else "Suche leer" if "returned no" in r else norm(r)[:25]
        return "ohne Webbild (%s)" % r, None, "other"
    x = GEN.search(m)
    if x: return "Bild-KI %s->%s" % (x.group(1), x.group(2)), None, "other"
    if ("Thumbnail" in m and "fallback route" in m) or ("thumbnail" in m and "falling back to" in m): return "Thumbnail-Ersatzroute", None, "other"
    if "Footage search failed" in m or "not answering searches" in m: return "ClipVault-Suche gestoert", None, "other"
    x = SCENE.search(m)
    if x: return "%sD-Szene verworfen" % x.group(1), None, "other"
    if "Paid fallback spend" in m: return "Ersatzkosten ueber 2x", None, "other"
    if "Transitions could not" in m: return "Uebergaenge nicht angewandt", None, "other"
    return None, None, None

def events(db, now, mins):
    top = db.execute("select max(rowid) from events").fetchone()[0] or 0
    w0, b0 = iso(now - mins * 60), iso(now - mins * 60 - 86400)
    q = "select ts, job_id, message from events where rowid > ? and ts >= ? and (%s)" % " or ".join(["message like ?"] * len(PATS))
    E = {k: collections.Counter() for k in ("win", "base", "kw", "kb", "fw", "fb", "job", "jobkept")}; E["jobkey"] = collections.defaultdict(collections.Counter)
    for ts, job, m in db.execute(q, (top - 300000, b0) + PATS):
        key, step, kind = classify(str(m))
        if not kind: continue
        w = ts >= w0
        if kind == "kept":
            (E["kw"] if w else E["kb"])[step] += 1
            if w and step in VIDEO: E["jobkept"][job] += 1
            continue
        if kind == "fb": (E["fw"] if w else E["fb"])[step] += 1
        (E["win"] if w else E["base"])[key] += 1
        if w and kind == "fb": E["job"][job] += 1; E["jobkey"][job][key] += 1
    return E

PFX = re.compile(r"^((?:\[[\w.:-]+\] ?)+)")
PYLVL = re.compile(r"(?:^|[\s:-])(WARNING|ERROR|CRITICAL)(?=[\s:]|$)")
INFO = re.compile(r"(?:^|[\s:-])(INFO|DEBUG)(?=[\s:]|$)")
BAD = re.compile(r"(?i)\b(failed|error|blocked|timed out|unavailable)\b")
HOST = re.compile(r"^https?://([^/]+)")
LST = "/root/mc/fallback-log-state.json"
# warnings that are no fallback signal: the archive fallback's own archive-only search run ends its stubbed YouTube
# rounds with this warning (16.12., archive-fallback-v1); real zero-candidate cases are counted from the event log.
IGNORE = ("filter_urls (field 'url'): ignore AttributeError",  # 22.12.2026: harmless, one line per picture found (DOI plugin of SearXNG has no doi field)
          "b-roll video round ended with zero candidates analyzed",)
AST = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-archive-fallback-stats.json"
EQS = AST.replace("vf-archive-fallback-stats", "vf-english-query-stats")   # english-query-v1 counters (hourly)   # archive-fallback-v1 counters (hourly)

def load(p, d=None):
    try: return json.load(open(p))
    except Exception: return d

def jkey(o):
    s = "".join(" |%s" % str(o.get(f))[:30] for f in ("provider", "status", "reason", "kind") if o.get(f) is not None)
    u = HOST.match(str(o.get("url") or ""))
    return s + (" |" + u.group(1) if u else "")

def logs(now, mins):
    """warn/error lines of the API container since the window start; the log keeps only ~30 MB (~2 h)"""
    w0t = now - mins * 60; w0 = iso(w0t)
    L = {"win": collections.Counter(), "lv": collections.Counter(), "first": None}
    try: p = subprocess.Popen(["docker", "logs", "--timestamps", "--since", "%dm" % int(mins + 1), C], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except Exception: return None
    for raw in p.stdout:
        l = raw.decode("utf-8", "replace").rstrip("\n"); ts = l[:19]
        if not l[:4].isdigit() or ts < w0: continue
        if L["first"] is None: L["first"] = ts
        body = TS.sub("", l[l.find(" ") + 1:])      # docker time, then the wrapper's own time, then [server] / [searxng] ...
        m = PFX.match(body); pre = NUM.sub("#", m.group(1).strip()) if m else ""; rest = body[m.end():] if m else body
        if rest.startswith("{"):
            if not any(x in rest for x in ('"level":40', '"level":50', '"level":60', '"level":"warn"', '"level":"error"', '"level":"fatal"')): continue
            try: o = json.loads(rest)
            except Exception: continue
            lvl = "warn" if o.get("level") in (40, "warn") else "error"
            key = "%s %s %s%s" % (lvl, pre, norm(str(o.get("msg")))[:80], jkey(o))
        else:
            head = rest[:160]; x = PYLVL.search(head)
            if x: lvl = "warn" if x.group(1) == "WARNING" else "error"
            elif INFO.search(head) or not pre or not BAD.search(head): continue
            else: lvl = "warn"
            j = rest.find("{"); tail = ""
            if j > 0:
                try: tail = jkey(json.loads(rest[j:]))
                except Exception: pass
                rest = rest[:j]
            key = "%s %s %s%s" % (lvl, pre, re.sub(r"^#-#-#[ T]#:#:#\S*\s*(?:-\s*)?", "", norm(rest.strip()))[:80], tail)
        L["win"][key] += 1; L["lv"][lvl] += 1
    p.wait()
    first = calendar.timegm(time.strptime(L["first"], "%Y-%m-%dT%H:%M:%S")) if L["first"] else now
    L["mins"] = max(1.0, (now - max(w0t, first)) / 60.0)
    return L

def log_spikes(L, save):
    """compare with the last 12 rounds (state file); the container log itself is too short for a day before"""
    runs = (load(LST, {}) or {}).get("runs", [])[-12:]
    bmins = sum(r["mins"] for r in runs); agg = collections.Counter()
    for r in runs: agg.update(r["c"])
    out = []
    if bmins >= 45:                                 # one earlier round (~1 h of log) is enough to see a 3x jump
        for k, n in L["win"].items():
            if any(x in k for x in IGNORE): continue
            exp = agg.get(k, 0) * L["mins"] / bmins
            if n >= 30 and n >= 3 * max(exp, 1.0): out.append((n / max(exp, 1.0), k, n, exp))
    if save:
        runs.append({"at": int(time.time()), "mins": round(L["mins"], 1), "c": {k: n for k, n in L["win"].items() if n >= 3}})
        json.dump({"runs": runs[-12:]}, open(LST, "w"))
    return sorted(out, reverse=True), agg, bmins

def archive(now, mins):
    """archive fallback (Destockd after YouTube found nothing, since 16.12.): hourly counters written by the API"""
    d = load(AST)
    if not d:   # no counters yet: show zeros while the switch is on, nothing when the module is not there
        k = load(AST.replace("-stats.json", ".json"))
        return collections.Counter() if k and k.get("enabled", True) else None
    h0 = time.strftime("%Y-%m-%dT%H", time.gmtime(now - mins * 60)); c = collections.Counter()
    for h, b in (d.get("hours") or {}).items():
        if h >= h0: c.update({k: v for k, v in b.items() if isinstance(v, int)})
    return c

def extreme(win, base, scale, nmin):
    out = []
    for k, n in win.items():
        exp = base.get(k, 0) * scale
        if n >= nmin and n >= 3 * max(exp, 1.0): out.append((n / max(exp, 1.0), k, n, exp))
    return sorted(out, reverse=True)

def run(db, now, mins, verbose=False, save=False):
    E = events(db, now, mins); L = logs(now, mins); bad = []
    def share(f, k, steps):
        a = sum(f[s] for s in steps); b = sum(k[s] for s in steps); return a, a + b, (100.0 * a / (a + b) if a + b else 0.0)
    steps = set(E["fw"]) | set(E["kw"]) | set(E["fb"]) | set(E["kb"]); anim = [s for s in steps if s not in VIDEO + PICTURE]
    vf, vn, vp = share(E["fw"], E["kw"], VIDEO); _, _, bp = share(E["fb"], E["kb"], VIDEO)
    af, an, ap = share(E["fw"], E["kw"], anim)
    rs = collections.Counter()
    for k, n in E["win"].items():
        if k.split("->")[0] in VIDEO: rs[k.split(" ", 1)[1]] += n
    why_v = ", ".join("%s %.0f %%" % (r, 100.0 * n / max(1, vf)) for r, n in rs.most_common(2)) or "-"
    grp = lambda pre: sum(n for k, n in E["win"].items() if k.startswith(pre))
    if vn >= 30 and vp >= 60: bad.append("B-Roll-Video ohne Clip %.0f %%" % vp)
    if an >= 10 and ap >= 30: bad.append("Animationen %.0f %% Fallback" % ap)
    for j, n in E["job"].most_common(2):
        if n >= 40 and n >= 0.8 * (n + E["jobkept"][j]): bad.append("Video %s %d Fallbacks (%s)" % (j[:8], n, E["jobkey"][j].most_common(1)[0][0]))
    for _, k, n, exp in extreme(E["win"], E["base"], mins * 60 / 86400.0, 20)[:3]: bad.append("%s %d (sonst %.0f)" % (k, n, exp))
    lt = ""; spikes, agg, bmins = [], collections.Counter(), 0
    if L:
        spikes, agg, bmins = log_spikes(L, save)
        lt = " | Log %.0f min: warn %d, error %d%s" % (L["mins"], L["lv"]["warn"], L["lv"]["error"], "" if bmins >= 45 else " (Vergleich ab naechster Runde)")
        for _, k, n, exp in spikes[:2]: bad.append("Log '%s' %d (sonst %.0f)" % (k[:90], n, exp))
    eqd = load(EQS)
    if eqd:
        h0 = time.strftime("%Y-%m-%dT%H", time.gmtime(now - mins * 60)); eqc = collections.Counter()
        for h, bk in (eqd.get("hours") or {}).items():
            if h >= h0: eqc.update({k: v for k, v in bk.items() if isinstance(v, int)})
        lt += " | Englisch ergaenzt: %d von %d" % (eqc["added"], eqc["checked"])
    ar = archive(now, mins)
    if ar is not None:
        kn = load(AST.replace("-stats.json", ".json")) or {}
        # Storyblocks after YouTube (archive-fallback-v2, 17.12.): hourly keys sbTried/sbFound/sbEmpty/sbSkipped/...
        if kn.get("storyblocks") or ar["sbTried"] or ar["sbSkipped"]:
            sbe = ar["sbErrors"] + ar["sbLimited"] + ar["sbTimeouts"]
            lt += " | Storyblocks: %d versucht, %d gefunden, %d leer%s%s" % (ar["sbTried"], ar["sbFound"], ar["sbEmpty"],
                  ", %d uebersprungen" % ar["sbSkipped"] if ar["sbSkipped"] else "", ", %d Fehler/Limit" % sbe if sbe else "")
            if sbe >= 10: bad.append("Storyblocks %d Fehler/Limit" % sbe)
        if kn.get("enabled", True) or ar["tried"]:   # archive switched off 17.12. (owner): only shown while it runs
            lt += " | Archiv: %d versucht, %d gefunden%s" % (ar["tried"], ar["found"], ", %d Fehler" % ar["errors"] if ar["errors"] else "")
            if ar["errors"] >= 10: bad.append("Archiv-Fallback %d Fehler" % ar["errors"])
    # 17.12. owner: "Mit fallback meine ich bei broll video nun nur mehr den prozentteil wenn auch storyblocks nichts fand":
    # the share already counts only final fallbacks (Storyblocks hits end as kept b_roll_video, 86 of 88 checked); label says so.
    line = ("FALLBACKS %.0f min: B-Roll-Video ohne Clip %.0f %% (YouTube und Storyblocks leer: %d von %d, Vortag %.0f %%; %s) | Animation %.0f %% (%d von %d) | ohne Webbild %d"
            " | Bild-KI-Ersatz %d | Thumbnail-Ersatz %d | ClipVault-Suche %d%s | auffaellig: %s"
            % (mins, vp, vf, vn, bp, why_v, ap, af, an, grp("ohne Webbild"), grp("Bild-KI"), grp("Thumbnail"), grp("ClipVault"), lt, "; ".join(bad) or "nichts"))
    if verbose:
        sc = mins * 60 / 86400.0
        print("events in window (expected from the day before):")
        for k, n in E["win"].most_common(25): print("  %4d (%5.1f) %s" % (n, E["base"].get(k, 0) * sc, k))
        print("kept in window:", dict(E["kw"]), "| fallbacks by step:", dict(E["fw"]))
        print("videos with most fallbacks (fallbacks, kept video):", [(j[:8], n, E["jobkept"][j]) for j, n in E["job"].most_common(4)])
        if L:
            print("log warn/error in %.0f min (expected from %d min of earlier rounds):" % (L["mins"], bmins))
            for k, n in L["win"].most_common(15): print("  %5d (%6.1f) %s" % (n, agg.get(k, 0) * L["mins"] / bmins if bmins else 0, k[:150]))
    return line, (["Fallbacks: " + "; ".join(bad)] if bad else [])

if __name__ == "__main__":
    a = [x for x in sys.argv[1:] if not x.startswith("-")]; mins = float(a[0]) if a else 120.0
    db = sqlite3.connect("file:%s?mode=ro" % DB, uri=True, timeout=20)
    print(run(db, time.time(), mins, "-v" in sys.argv, "--save" in sys.argv)[0])
