# 12.12.2026: replay 42 fresh production scorer requests on router candidates, streamed like production. Keys never printed.
import json, glob, os, sys, time, urllib.request, urllib.error, socket, re, statistics as st, collections
from concurrent.futures import ThreadPoolExecutor
_g = socket.getaddrinfo
socket.getaddrinfo = lambda h, *a, **k: [x for x in _g(h, *a, **k) if x[0] == socket.AF_INET] or _g(h, *a, **k)
B = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"; D = B + os.environ.get("SET", "vision-compare-20261212") + "/"
KEY = open(B + "surplus-fifth-key").read().strip()
def call(p):
    p = dict(p, stream=True, stream_options={"include_usage": True}); t = time.time()
    req = urllib.request.Request("https://api.surplusintelligence.ai/v1/chat/completions", data=json.dumps(p).encode(), headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        txt, us, fin, cost = [], None, None, None
        with urllib.request.urlopen(req, timeout=300) as r:
            for line in r:
                if not line.startswith(b"data:"): continue
                s = line[5:].strip()
                if s == b"[DONE]": break
                j = json.loads(s)
                if j.get("usage"): us = j["usage"]
                for k in ("buyer_cost_micro", "cost"):
                    if j.get(k) is not None: cost = j[k]
                for c in j.get("choices") or []:
                    d = c.get("delta") or {}
                    if d.get("content"): txt.append(d["content"])
                    fin = c.get("finish_reason") or fin
        return {"status": 200, "content": "".join(txt), "usage": us, "finish": fin, "topcost": cost, "sec": time.time() - t}
    except urllib.error.HTTPError as e: return {"status": e.code, "err": e.read()[:300].decode("utf8", "replace"), "sec": time.time() - t}
    except Exception as e: return {"status": 0, "err": type(e).__name__ + str(e)[:200], "sec": time.time() - t}
def run(a):
    m, f = a; name = m.replace("#2", ""); out = D + "replay/" + m + "/" + os.path.basename(f)
    if os.path.exists(out) and json.load(open(out)).get("status") == 200: return
    os.makedirs(os.path.dirname(out), exist_ok=True); p = json.load(open(f))["payload"]
    for i in range(4):
        r = call(dict(p, model=name)); r.setdefault("tries", i + 1)
        if r["status"] == 200: break
        time.sleep(3)
    json.dump(r, open(out, "w"))
if __name__ == "__main__":
    ms = sys.argv[1].split(","); fs = sorted(glob.glob(D + "captured/*.json"))
    with ThreadPoolExecutor(int(os.environ.get("PAR", "24"))) as ex: list(ex.map(run, [(m, f) for f in fs for m in ms]))
    for m in ms:
        rs = [json.load(open(x)) for x in glob.glob(D + "replay/" + m + "/*.json")]; ok = [r for r in rs if r["status"] == 200]
        print("%-28s ok %d/%d empty %d median %.0f s | %s" % (m, len(ok), len(rs), sum(not r["content"].strip() for r in ok), st.median(r["sec"] for r in ok) if ok else 0, collections.Counter(r["status"] for r in rs)))
    print(json.dumps((ok or [{}])[0].get("usage"))[:500], (ok or [{}])[0].get("topcost"))
