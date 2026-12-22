"""home-dispatch-10min.py <slots> [prefetch=3] [minutes=10] (2026-12-21, owner: "teste mal für 10 min mit 55"): one longer run of a
Home dispatch limit, then back to 48 for the same time as the second baseline. Same meters as home-dispatch-try.py.
Stops only when two minutes in a row fall below a third of the baseline. Never keeps the new value by itself."""
import json, subprocess, sys, time

NEW, PRE = int(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 3
MIN = int(sys.argv[3]) if len(sys.argv) > 3 else 10
D = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"
LIMIT, LOG = D + "pc-home-dispatch-limit.json", D + "vf-home-offload-timing.jsonl"
STATE = ("(()=>{const a=[...(globalThis.__vfHomeRecoveryItems||new Map()).values()];const q=globalThis.__vfHomeQueue.stats();"
         "return JSON.stringify({scopes:q.active,cap:q.capacity,rec:a.length,wait:a.filter(x=>!x.started).length,queued:q.queued})})()")


def put(d):
    open(LIMIT, "w").write(json.dumps(d))  # same inode, read live every second


def rows(a, b):
    out = []
    with open(LOG, "rb") as f:
        f.seek(0, 2); n = f.tell(); f.seek(max(0, n - 6000000)); f.readline()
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


OLD = open(LIMIT).read()
t = time.time(); base = show("48 before 10", t - 600, t); show("48 before 5", t - 300, t)
low = 0
try:
    put({"slots": NEW, "prefetch": PRE} if PRE != 3 else {"slots": NEW}); print("set", open(LIMIT).read(), flush=True)
    time.sleep(60); t0 = time.time()
    for i in range(MIN):
        time.sleep(60); r = show("%d min %d" % (NEW, i + 1), time.time() - 60, time.time())
        low = low + 1 if r < base / 3 else 0
        if low == 2: print("two bad minutes: stop", flush=True); break
    new = show("%d total" % NEW, t0, time.time())
finally:
    open(LIMIT, "w").write(OLD); print("restored", OLD, flush=True)
time.sleep(60); t1 = time.time(); time.sleep(300); after = show("48 after", t1, time.time())
print("RESULT %d: %.1f/min | 48: %.1f before, %.1f after" % (NEW, new, base, after))
