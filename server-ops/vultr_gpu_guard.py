#!/usr/bin/env python3
"""Cost guard for the Vultr GPU pod (owner 11.12.2026: run "bis unser guthaben verbraucht ist" - never beyond the credit).
The account key arrives on stdin and is kept in memory only (never written to disk). Every 10 min: remaining credit =
-balance - pending_charges; at <= LIMIT USD the instance is destroyed so nothing is charged to the card. Log:
/var/log/vultr-gpu-guard.log. Stop: kill the process (instance keeps running) - only with the owner's word."""
import json, os, socket, sys, time, urllib.request
_gai = socket.getaddrinfo
socket.getaddrinfo = lambda h, *a, **k: [x for x in _gai(h, *a, **k) if x[0] == socket.AF_INET]
KEY = sys.stdin.read().strip(); LIMIT = 3.0; HOURLY = 0.471
CREDIT = os.environ.get("VULTR_CREDIT", "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-vultr-credit.json")
st = json.load(open(os.environ.get("VULTR_STATE", "/root/vultr-gpu/state.json"))); IID = st["instance_id"]
def log(m):
    with open(os.environ.get("VULTR_LOG", "/var/log/vultr-gpu-guard.log"), "a") as f: f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + " " + m + "\n")
def call(method, path):
    req = urllib.request.Request("https://api.vultr.com/v2" + path, method=method, headers={"Authorization": "Bearer " + KEY})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            t = r.read().decode(); return r.status, (json.loads(t) if t else {})
    except urllib.error.HTTPError as e: return e.code, {"error": e.read().decode()[:200]}
    except Exception as e: return 0, {"error": str(e)[:200]}
log("guard start instance %s limit %.2f USD" % (IID, LIMIT))
while True:
    c, r = call("GET", "/account")
    if c == 200:
        a = r["account"]; remaining = -float(a.get("balance") or 0) - float(a.get("pending_charges") or 0)
        ci, ri = call("GET", f"/instances/{IID}")
        status = ri.get("instance", {}).get("status") if ci == 200 else ("gone" if ci == 404 else "?%s" % ci)
        log("remaining %.2f USD, instance %s" % (remaining, status))
        try:  # for the VidForge UI (GET /api/vf-custom/pods); no secrets
            tmp = CREDIT + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "remainingUsd": round(remaining, 2), "limitUsd": LIMIT,
                           "hourlyUsd": HOURLY, "instanceStatus": status, "plan": "vcg-a16-6c-60g-16vram", "region": "fra"}, f)
            os.chmod(tmp, 0o644); os.replace(tmp, CREDIT)
        except Exception as e:
            log("credit file write failed: %s" % str(e)[:120])
        if ci == 404: log("instance gone - guard ends"); break
        if remaining <= LIMIT:
            cd, rd = call("DELETE", f"/instances/{IID}")
            log("credit at limit -> DELETE instance: http %s %s" % (cd, rd.get("error", "")))
            if cd in (200, 204): break
    else:
        log("account read failed http %s %s" % (c, r.get("error", "")))
    time.sleep(600)
