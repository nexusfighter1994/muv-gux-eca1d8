"""home-dispatch-try.py <slots> [prefetch=3] (2026-12-21, runs on the server): clean try of a Home dispatch limit.
Baseline = the last 5 min from the offload log at the current limit; then the new limit is set live (no restart),
1 min ramp, 4 min measured, then back to 48 for 1 + 3 min as a second baseline. Keeps the new limit only when it is
>= 10 % better than BOTH baselines. Goes back at once when a minute falls below half of the baseline (after the ramp)."""
import json, subprocess, sys, time

NEW, PRE = int(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 3
D = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"
LIMIT, LOG = D + "pc-home-dispatch-limit.json", D + "vf-home-offload-timing.jsonl"
STATE = ("(()=>{const a=[...(globalThis.__vfHomeRecoveryItems||new Map()).values()];const q=globalThis.__vfHomeQueue.stats();"
         "return JSON.stringify({scopes:q.active,cap:q.capacity,rec:a.length,wait:a.filter(x=>!x.started).length,queued:q.queued})})()")


def put(d):
    open(LIMIT, "w").write(json.dumps(d))  # same inode, read live every second


def rows(a, b):
    out = []
    with open(LOG, "rb") as f:
        f.seek(0, 2); n = f.tell(); f.seek(max(0, n - 1500000)); f.readline()
        for l in f:
            try: r = json.loads(l)
            except ValueError: continue
            if a <= r["t"] < b: out.append(r)
    return out


def show(label, a, b):
    r = rows(a, b); ok = [x for x in r if x.get("result") == "ok"]; m = (b - a) / 60
    avg = lambda k: sum(x.get(k) or 0 for x in ok) / max(1, len(ok))
    import base64
    try:
        st = subprocess.run(["docker", "exec", "-e", "PORT=9229", "aufsetzen-vidforge", "timeout", "20", "node", "/tmp/evp.mjs",
                             base64.b64encode(STATE.encode()).decode()], capture_output=True, text=True, timeout=30).stdout.strip()
    except Exception as e: st = type(e).__name__
    print("%s %-14s ok %.1f/min (all %.1f) | gpu %d %% | avg s up %.1f render %.1f down %.1f total %.1f | %s" % (
        time.strftime("%H:%M:%S"), label, len(ok) / m, len(r) / m, 100 * sum(x.get("lane") == "gpu" for x in ok) / max(1, len(ok)),
        avg("upload") + avg("transferIn"), avg("render"), avg("download"), avg("total"), st), flush=True)
    return len(ok) / m


t = time.time(); base = show("48 before", t - 300, t)
try:
    put({"slots": NEW, "prefetch": PRE}); print("set", open(LIMIT).read(), flush=True)
    time.sleep(60); t0 = time.time(); bad = False
    for i in range(4):
        time.sleep(60); r = show("%d min %d" % (NEW, i + 1), time.time() - 60, time.time())
        if r < base * 0.5: bad = True; print("below half of the baseline: stop", flush=True); break
    new = show("%d total" % NEW, t0, time.time())
finally:
    put({"slots": 48})
if not bad:
    time.sleep(60); t1 = time.time(); time.sleep(180); after = show("48 after", t1, time.time())
    if new >= 1.1 * base and new >= 1.1 * after:
        put({"slots": NEW, "prefetch": PRE}); print("KEEP %d: %.1f vs %.1f / %.1f" % (NEW, new, base, after))
    else: print("BACK TO 48: %d gave %.1f, 48 gave %.1f before and %.1f after" % (NEW, new, base, after))
else: print("BACK TO 48: %d gave %.1f vs %.1f" % (NEW, new, base))
print("limit now", open(LIMIT).read())
