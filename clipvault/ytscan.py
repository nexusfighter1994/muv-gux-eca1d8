# Scan ClipVault proxies with ONE yt-dlp setting; keeps pass/fail per proxy id in /tmp/ytscan-<tag>.json. No proxy URLs printed.
# usage: ytscan.py <tag> <count|all|@file> <threads> <client or 'default'> [repeat] [-- extra args]
import sqlite3, subprocess, sys, random, json, time, os, re, collections, concurrent.futures as cf
tag, which, threads, client = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
rest = sys.argv[5:]
EXTRA = rest[rest.index("--") + 1:] if "--" in rest else []
repeat = int(rest[0]) if rest and rest[0] != "--" else 1
con = sqlite3.connect("file:/app/data/app.db?mode=ro", uri=True, timeout=30)
rows = con.execute("select p.id, p.proxy_url, coalesce(g.name,'(ohne Gruppe)') from proxies p left join proxy_groups g on g.id=p.group_id where p.is_active=1").fetchall()
vids = list(dict.fromkeys(r[0] for r in con.execute("select url from tasks where platform='youtube' and url like '%watch?v=%' order by rowid desc limit 600")))
con.close()
by = {r[0]: r for r in rows}
if which.startswith("@"):
    ids = [i for i in json.load(open(which[1:])) if i in by]
elif which == "all":
    ids = list(by)
else:
    ids = random.sample(list(by), int(which))
random.shuffle(vids)
cargs = [] if client == "default" else ["--extractor-args", "youtube:player_client=" + client]
def run(job):
    pid, k = job
    url = random.choice(vids)
    out = f"/tmp/ytt/{tag}_{pid[:8]}_{k}_%(id)s.%(ext)s"
    cmd = ["yt-dlp", "--proxy", by[pid][1], "--no-cache-dir", "--no-playlist", "--js-runtimes", "deno", "--remote-components", "ejs:github",
           "-f", "bv*[height<=720]+ba/b[height<=720]/b", "--test", "--no-part", "--force-overwrites", "-o", out, "--socket-timeout", "30", "--retries", "1", *cargs, *EXTRA, url]
    t0 = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=150)
        txt = (p.stdout or "") + "\n" + (p.stderr or ""); ok = p.returncode == 0
    except subprocess.TimeoutExpired:
        txt, ok = "ERROR: TIMEOUT150", False
    err = ""
    if not ok:
        m = re.findall(r"ERROR: (.*)", txt); e = m[-1] if m else txt.strip()[-160:]
        err = ("RATE_LIMITED" if "rate-limited" in e else "ANTI_BOT" if "not a bot" in e else "TIMEOUT" if "TIMEOUT150" in e else "HTTP403" if "403" in e
               else "NO_FORMAT" if "Requested format is not available" in e else "EMBED_OFF" if "other websites" in e or "embed" in e.lower() else "PROXY" if "proxy" in e.lower() or "Tunnel" in e
               else re.sub(r"\[youtube\] [\w-]{11}: ", "", e)[:80])
    return pid, ok, err, round(time.time() - t0, 1)
os.makedirs("/tmp/ytt", exist_ok=True)
t0 = time.time(); res = collections.defaultdict(list)
with cf.ThreadPoolExecutor(max_workers=threads) as ex:
    for pid, ok, err, s in ex.map(run, [(i, k) for k in range(repeat) for i in ids]):
        res[pid].append((ok, err, s))
out = {pid: [[int(o), e] for o, e, s in v] for pid, v in res.items()}
json.dump(out, open(f"/tmp/ytscan-{tag}.json", "w"))
passed = [pid for pid, v in res.items() if any(o for o, e, s in v)]
allok = [pid for pid, v in res.items() if all(o for o, e, s in v)]
json.dump(passed, open(f"/tmp/ytscan-{tag}-pass.json", "w"))
tot = sum(len(v) for v in res.values()); oks = sum(1 for v in res.values() for o, e, s in v if o)
print(f"{tag}: client {client} | proxies {len(ids)} x{repeat} | attempts ok {oks}/{tot} | proxies any-ok {len(passed)} all-ok {len(allok)} | secs {round(time.time()-t0)}")
print("errors:", collections.Counter(e for v in res.values() for o, e, s in v if not o).most_common(5))
g = collections.Counter(by[p][2] for p in passed); gt = collections.Counter(by[p][2] for p in ids)
print("pass by group:", {k: f"{g.get(k,0)}/{gt[k]}" for k in gt})
if repeat > 1:
    print("ok-count per proxy:", sorted(collections.Counter(sum(o for o, e, s in v) for v in res.values()).items()))
for f in os.listdir("/tmp/ytt"):
    try: os.remove(os.path.join("/tmp/ytt", f))
    except OSError: pass
