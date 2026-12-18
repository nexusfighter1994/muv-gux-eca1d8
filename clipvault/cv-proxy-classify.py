# cv-proxy-classify.py (2026-12-18, owner: "ClipVault modden ... Ich will meine proxys weiter verwenden")
# YouTube walls most datacenter proxies with "Sign in to confirm you're not a bot", but a stable part of the pool still
# passes the embedded player (web_embedded): 18.12. 12:06Z 172 of 1400 passed 3 of 3 tests, the rest failed 298 of 300.
# This script keeps ClipVault's own per-proxy "usage" field in step with that:
#   passes the embedded player  -> usage "download" (video downloads only run on these)
#   walled                      -> usage "scrape"   (YouTube search still works on them)
# Runs INSIDE the ClipVault container (host cron: docker exec -i aufsetzen-clipvault python3 - < this file).
# Never deletes or switches off a proxy, prints no proxy URL. One line of output per run.
# Off: touch /app/data/cv-proxy-classify-off (host: clipvault-data volume). Undo all: UPDATE proxies SET usage='all'.
import collections, concurrent.futures as cf, json, os, random, re, sqlite3, subprocess, sys, time

DB = "/app/data/app.db"
OFF = "/app/data/cv-proxy-classify-off"
STATE = "/app/data/cv-proxy-classify-state.json"
THREADS = int(os.environ.get("CV_CLASSIFY_THREADS", "30"))
MIN_CLEAN = int(os.environ.get("CV_CLASSIFY_MIN_CLEAN", "60"))   # below this nothing is demoted (never starve downloads)
DRY = "--dry" in sys.argv
FALLBACK_VIDEOS = ["https://www.youtube.com/watch?v=jNQXAC9IVRw", "https://www.youtube.com/watch?v=aqz-KE-bpKQ"]


def classify_output(ok, text):
    if ok:
        return "ok"
    errs = re.findall(r"ERROR: (.*)", text)
    e = errs[-1] if errs else text.strip()[-200:]
    if "not a bot" in e or "rate-limited" in e:
        return "walled"
    if "other websites" in e or "Video unavailable" in e or "Private video" in e or "age" in e.lower():
        return "video"          # says nothing about the proxy
    return "other"              # proxy/timeout/unknown: no decision


def test_proxy(url, video, timeout=90, client="web_embedded"):
    cargs = ["--extractor-args", "youtube:player_client=" + client] if client else []   # None = yt-dlp's normal clients
    cmd = ["yt-dlp", "--proxy", url, "--no-cache-dir", "--no-playlist", "--js-runtimes", "deno", "--remote-components", "ejs:github",
           *cargs, "-f", "bv*+ba/b", "--simulate", "--socket-timeout", "20", "--retries", "0", video]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return classify_output(p.returncode == 0, (p.stdout or "") + "\n" + (p.stderr or ""))
    except subprocess.TimeoutExpired:
        return "other"


def decide(usage, first, second=None):
    """New usage for one proxy. first/second: ok | walled | video | other | None."""
    if first == "ok" or second == "ok":
        return "download"
    if first == "walled":
        if usage == "download":
            return "scrape" if second == "walled" else "download"   # a clean proxy needs two walls in a row
        return "scrape"
    return usage                                                      # no verdict: leave it


def main():
    if os.path.exists(OFF):
        print("cv-proxy-classify: off (switch file)")
        return 0
    t0 = time.time()
    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=30)
    rows = con.execute("select id, proxy_url, usage from proxies where is_active=1").fetchall()
    leased = {r[0] for r in con.execute("select proxy_id from proxy_leases")}
    vids = [r[0] for r in con.execute("select url from tasks where platform='youtube' and status='completed' and url like '%watch?v=%' order by rowid desc limit 300")]
    con.close()
    vids = list(dict.fromkeys(vids)) or FALLBACK_VIDEOS
    todo = [r for r in rows if r[0] not in leased]

    def first_pass(r):
        return r[0], test_proxy(r[1], random.choice(vids))
    with cf.ThreadPoolExecutor(max_workers=THREADS) as ex:
        first = dict(ex.map(first_pass, todo))
    # second look: clean proxies that looked walled, and anything where only the video was the problem
    again = [r for r in todo if (r[2] == "download" and first[r[0]] == "walled") or first[r[0]] == "video"]
    with cf.ThreadPoolExecutor(max_workers=THREADS) as ex:
        second = dict(ex.map(first_pass, again))
    new = {r[0]: decide(r[2], first[r[0]], second.get(r[0])) for r in todo}
    for r in rows:
        new.setdefault(r[0], r[2])                                    # leased ones stay as they are
    old = {r[0]: r[2] for r in rows}
    clean = [i for i, u in new.items() if u == "download"]
    promote = [i for i in new if new[i] == "download" and old[i] != "download"]
    demote = [i for i in new if new[i] == "scrape" and old[i] != "scrape"]
    kept_floor = False
    if len(clean) < MIN_CLEAN:
        demote = [i for i in demote if old[i] != "download"]          # keep every proxy that downloads today
        kept_floor = True
    if not DRY and (promote or demote):
        w = sqlite3.connect(DB, timeout=30)
        w.execute("PRAGMA busy_timeout=30000")
        w.execute("BEGIN IMMEDIATE")
        for ids, usage in ((promote, "download"), (demote, "scrape")):
            for k in range(0, len(ids), 400):
                chunk = ids[k:k + 400]
                w.execute("UPDATE proxies SET usage=? WHERE id IN (%s)" % ",".join("?" * len(chunk)), (usage, *chunk))
        w.commit()
        w.close()
    # v2: is the normal route coming back? One try with yt-dlp's normal clients on up to 60 clean proxies (log only).
    sample = random.sample([r for r in todo if new[r[0]] == "download"], min(60, len([r for r in todo if new[r[0]] == "download"])))
    with cf.ThreadPoolExecutor(max_workers=THREADS) as ex:
        normal = list(ex.map(lambda r: test_proxy(r[1], random.choice(vids), client=None), sample))
    c = collections.Counter(first.values())
    line = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "tested": len(todo), "leased": len(leased), "first": dict(c),
            "clean": len([i for i in new if (old[i] == "download" and i not in demote) or i in promote]), "promoted": len(promote),
            "demoted": len(demote), "normal_ok": "%d/%d" % (normal.count("ok"), len(normal)), "floor": kept_floor, "dry": DRY, "secs": round(time.time() - t0)}
    try:
        json.dump(line, open(STATE, "w"))
    except OSError:
        pass
    print("cv-proxy-classify " + json.dumps(line))
    return 0


if __name__ == "__main__":
    sys.exit(main())
