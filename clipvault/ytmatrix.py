# Test matrix: which yt-dlp settings get a YouTube video through ClipVault's proxies. Read-only on the DB, prints no proxy URLs.
# usage: ytmatrix.py <per_variant> <variant,variant,...|all> [extra yt-dlp args after --]
import sqlite3, subprocess, sys, random, json, time, os, re, collections, concurrent.futures as cf
N = int(sys.argv[1]) if len(sys.argv) > 1 else 6
WANT = sys.argv[2] if len(sys.argv) > 2 else "all"
EXTRA = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
VARIANTS = {
 "default": [],
 "web_safari": ["--extractor-args", "youtube:player_client=web_safari"],
 "mweb": ["--extractor-args", "youtube:player_client=mweb"],
 "tv": ["--extractor-args", "youtube:player_client=tv"],
 "tv_simply": ["--extractor-args", "youtube:player_client=tv_simply"],
 "android_vr": ["--extractor-args", "youtube:player_client=android_vr"],
 "ios": ["--extractor-args", "youtube:player_client=ios"],
 "android": ["--extractor-args", "youtube:player_client=android"],
 "web_embedded": ["--extractor-args", "youtube:player_client=web_embedded"],
 "web": ["--extractor-args", "youtube:player_client=web"],
 "default_imp": ["--impersonate", "chrome"],
 "tv_imp": ["--extractor-args", "youtube:player_client=tv", "--impersonate", "chrome"],
 "web_safari_imp": ["--extractor-args", "youtube:player_client=web_safari", "--impersonate", "safari"],
 "android_vr_noweb": ["--extractor-args", "youtube:player_client=android_vr;player_skip=webpage,configs"],
 "tv_noweb": ["--extractor-args", "youtube:player_client=tv;player_skip=webpage"],
}
names = list(VARIANTS) if WANT == "all" else WANT.split(",")
con = sqlite3.connect("file:/app/data/app.db?mode=ro", uri=True, timeout=30)
now = con.execute("select strftime('%Y-%m-%dT%H:%M:%S','now')").fetchone()[0]
prox = con.execute("select id, proxy_url from proxies where is_active=1 and id not in (select proxy_id from proxy_cooldowns where ready_at > ?) and id not in (select proxy_id from proxy_leases)", (now,)).fetchall()
vids = [r[0] for r in con.execute("select url from tasks where platform='youtube' and url like '%watch?v=%' order by rowid desc limit 400")]
con.close()
random.shuffle(prox); random.shuffle(vids)
vids = list(dict.fromkeys(vids)) or ["https://www.youtube.com/watch?v=jNQXAC9IVRw"]
jobs = []
for vi, name in enumerate(names):
    for k in range(N):
        pid, purl = prox.pop()
        jobs.append((name, pid, purl, vids[(vi * N + k) % len(vids)]))
os.makedirs("/tmp/ytt", exist_ok=True)
def run(job):
    name, pid, purl, url = job
    out = f"/tmp/ytt/{name}_{pid[:8]}_%(id)s.%(ext)s"
    cmd = ["yt-dlp", "--proxy", purl, "--no-cache-dir", "--no-playlist", "--js-runtimes", "deno", "--remote-components", "ejs:github",
           "-f", "bv*[height<=720]+ba/b[height<=720]/b", "--test", "--no-part", "--force-overwrites", "-o", out, "--socket-timeout", "30", "--retries", "1",
           *VARIANTS[name], *EXTRA, url]
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=150)
        txt = (p.stdout or "") + "\n" + (p.stderr or "")
        ok = p.returncode == 0
    except subprocess.TimeoutExpired:
        txt, ok = "TIMEOUT150", False
    err = ""
    if not ok:
        m = re.findall(r"ERROR: (.*)", txt)
        e = m[-1] if m else txt.strip()[-160:]
        if "rate-limited" in e: err = "RATE_LIMITED"
        elif "not a bot" in e: err = "ANTI_BOT"
        elif "TIMEOUT150" in e: err = "TIMEOUT"
        elif "403" in e: err = "HTTP403"
        elif "Requested format is not available" in e: err = "NO_FORMAT"
        elif "Unable to connect to proxy" in e or "ProxyError" in e or "Tunnel connection failed" in e: err = "PROXY"
        else: err = re.sub(r"\[youtube\] [\w-]{11}: ", "", e)[:90]
    warn = "POT" if re.search(r"po.?token", txt, re.I) else ""
    return name, ok, err, round(time.time() - t0, 1), warn
t0 = time.time()
res = collections.defaultdict(list)
with cf.ThreadPoolExecutor(max_workers=12) as ex:
    for name, ok, err, s, warn in ex.map(run, jobs):
        res[name].append((ok, err, s, warn))
print("proxies free:", len(prox) + len(jobs), "| videos:", len(vids), "| secs:", round(time.time() - t0))
for name in names:
    r = res[name]
    oks = sum(1 for x in r if x[0])
    errs = collections.Counter(x[1] for x in r if not x[0]).most_common(4)
    med = sorted(x[2] for x in r)[len(r) // 2]
    pot = sum(1 for x in r if x[3])
    print(f"{name:18s} ok {oks}/{len(r)}  med {med}s  potwarn {pot}  {errs}")
for f in os.listdir("/tmp/ytt"):
    try: os.remove(os.path.join("/tmp/ytt", f))
    except OSError: pass
