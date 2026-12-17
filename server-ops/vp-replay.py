# 17.12.2026 visual-plan test (owner: "deepseek-v4.1-flash-1214 auch in den Vergleich miteinbeziehen! Und testen go!").
# Replays the captured production visualPlannerDocs requests (vp-capture-20261217.js) on Surplus models, streamed like
# production, with a hard budget: no new call once the paid cost reaches BUDGET_MICRO. Keys are never printed.
#   vp-replay.py prod                      what each production leg answered (attempts.jsonl from the capture)
#   vp-replay.py run MODEL[,MODEL] [RUNS]  replay every captured request RUNS times per model (default 2)
#   vp-replay.py report                    table per model
import json, glob, os, sys, time, re, threading, socket, statistics as st, collections, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
_g = socket.getaddrinfo
socket.getaddrinfo = lambda h, *a, **k: [x for x in _g(h, *a, **k) if x[0] == socket.AF_INET] or _g(h, *a, **k)
B = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"
D = B + "vp-compare-20261217/"
BUDGET = int(os.environ.get("BUDGET_MICRO", "100000"))
LIST = {"deepseek-v4.1-flash": (0.2117, 0.876), "deepseek-v4.1-flash-1017": (0.15, 0.70), "deepseek-v4.1-flash-1214": (0.10, 0.60)}  # $ per M in/out
spent = [0]; lock = threading.Lock(); skipped = collections.Counter()


def call(p, key):
    p = dict(p, stream=True, stream_options={"include_usage": True}); t = time.time()
    req = urllib.request.Request("https://api.surplusintelligence.ai/v1/chat/completions", data=json.dumps(p).encode(),
                                 headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    try:
        txt, rs, us, fin, cost = [], 0, None, None, None
        with urllib.request.urlopen(req, timeout=900) as r:
            for line in r:
                if not line.startswith(b"data:"): continue
                s = line[5:].strip()
                if s == b"[DONE]": break
                try: j = json.loads(s)
                except Exception: continue
                if j.get("usage"): us = j["usage"]
                for k in ("buyer_cost_micro", "cost"):
                    if j.get(k) is not None: cost = j[k]
                for c in j.get("choices") or []:
                    d = c.get("delta") or {}
                    if d.get("content"): txt.append(d["content"])
                    rc = d.get("reasoning_content") or d.get("reasoning")
                    if isinstance(rc, str): rs += len(rc)
                    fin = c.get("finish_reason") or fin
        return {"status": 200, "content": "".join(txt), "reasoningChars": rs, "usage": us, "finish": fin, "topcost": cost, "sec": round(time.time() - t, 1)}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "err": e.read()[:300].decode("utf8", "replace"), "sec": round(time.time() - t, 1)}
    except Exception as e:
        return {"status": 0, "err": type(e).__name__ + str(e)[:200], "sec": round(time.time() - t, 1)}


def cost_of(r, model):
    """Paid cost in micro-$: Surplus' own figure, else list price x tokens (upper bound, marked)."""
    u = r.get("usage") or {}
    c = u.get("buyer_cost_micro")
    if c is None and r.get("topcost") is not None:
        c = r["topcost"] if r["topcost"] > 1 else r["topcost"] * 1e6
    if c is not None: return int(c), False
    if r.get("status") != 200: return 0, False
    i, o = LIST.get(model, (0.3, 1.2))
    return int((u.get("prompt_tokens") or 20000) * i + (u.get("completion_tokens") or 30000) * o), True


def plan_of(content):
    c = re.sub(r"^```(?:json)?\s*|\s*```$", "", (content or "").strip())
    try: j = json.loads(c)
    except Exception: return False, None
    plan = j if isinstance(j, list) else (j.get("video_plan") if isinstance(j, dict) else None)
    return True, plan if isinstance(plan, list) else None


def covered(plan):
    """distinct chunk ids in the plan (any field named like chunk*), else the item count"""
    ids = set()
    for it in plan or []:
        if isinstance(it, dict):
            for k, v in it.items():
                if "chunk" in k.lower() and isinstance(v, (int, str)): ids.add(str(v)); break
    return len(ids) if ids else len(plan or [])


def run_one(a):
    m, f, k, key = a
    with lock:
        if spent[0] >= BUDGET: skipped[m] += 1; return
    out = D + "replay/%s/%s-r%d.json" % (m, os.path.basename(f)[:-5], k)
    if os.path.exists(out) and json.load(open(out)).get("status") == 200: return
    os.makedirs(os.path.dirname(out), exist_ok=True)
    p = dict(json.load(open(f))["payload"], model=m, reasoning_effort="high", max_tokens=65536)
    p.pop("max_completion_tokens", None)
    for i in range(3):
        r = call(p, key); r["tries"] = i + 1
        c, est = cost_of(r, m); r["costMicro"] = c; r["costEstimated"] = est
        with lock: spent[0] += c
        if r["status"] == 200 or spent[0] >= BUDGET or r["status"] == 404: break
        time.sleep(3)
    json.dump(r, open(out, "w"))


def report():
    caps = {os.path.basename(f)[:-5]: json.load(open(f)).get("chunks") for f in glob.glob(D + "captured/*.json")}
    print("Faelle:", len(caps), "Abschnitte je Fall:", sorted(v for v in caps.values() if v))
    for m in sorted(os.listdir(D + "replay")) if os.path.isdir(D + "replay") else []:
        rs = []
        for x in sorted(glob.glob(D + "replay/%s/*.json" % m)):
            r = json.load(open(x)); r["case"] = os.path.basename(x).rsplit("-r", 1)[0]; rs.append(r)
        ok = [r for r in rs if r["status"] == 200]
        val = [(r, plan_of(r["content"])) for r in ok]
        good = [r for r, (v, p) in val if v and p is not None and caps.get(r["case"]) and covered(p) >= caps[r["case"]]]
        valid = sum(1 for r, (v, p) in val if v)
        rt = [((r.get("usage") or {}).get("completion_tokens_details") or {}).get("reasoning_tokens") or 0 for r in ok]
        ct = [(r.get("usage") or {}).get("completion_tokens") or 0 for r in ok]
        print("%-26s Antworten %d/%d | gueltiges JSON %d | alle Abschnitte %d | Median %s s | Ausgabe-Token Median %s (davon Denken %s) | Ende %s | Kosten %.4f $%s" % (
            m, len(ok), len(rs), valid, len(good), round(st.median([r["sec"] for r in ok]), 0) if ok else "-",
            int(st.median(ct)) if ct else "-", int(st.median(rt)) if rt else "-", dict(collections.Counter(r.get("finish") for r in ok)),
            sum(r.get("costMicro", 0) for r in rs) / 1e6, " (teils geschaetzt)" if any(r.get("costEstimated") for r in rs) else ""))
        for r, (v, p) in val:
            if not (v and p is not None and caps.get(r["case"]) and covered(p) >= caps[r["case"]]):
                print("   %s: %s, %d Zeichen, Abschnitte %s von %s, Ende %s" % (r["case"], "JSON ok" if v else "JSON kaputt", len(r["content"]), covered(p) if p else 0, caps.get(r["case"]), r.get("finish")))
        errs = collections.Counter((r.get("err") or "")[:110] for r in rs if r["status"] != 200)
        if errs: print("   Fehler:", dict(errs.most_common(3)))


def prod():
    p = D + "attempts.jsonl"
    if not os.path.exists(p): print("noch keine Produktionsversuche"); return
    rows = [json.loads(l) for l in open(p) if l.strip()]
    by = collections.defaultdict(list)
    for r in rows: by[(r.get("host"), r.get("model"))].append(r)
    for (h, m), rs in sorted(by.items(), key=lambda x: -len(x[1])):
        ok = [r for r in rs if r.get("status") == 200]
        full = [r for r in ok if r.get("valid") and r.get("chunks") and r.get("plan") == r.get("chunks")]
        print("%-34s %-30s Versuche %d | 200 %d | gueltig %d | vollstaendig %d | Ende %s | max_tokens %s | Zeichen %s" % (
            h, m, len(rs), len(ok), sum(1 for r in ok if r.get("valid")), len(full), dict(collections.Counter(r.get("finish") for r in ok)),
            sorted({r.get("max_tokens") for r in rs}, key=str), [r.get("contentChars") for r in ok][:6]))
        bad = collections.Counter(str(r.get("status")) + " " + (r.get("errBody") or r.get("fetchError") or r.get("readError") or "")[:90] for r in rs if r.get("status") != 200)
        if bad: print("   ", dict(bad.most_common(3)))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "report"
    if cmd == "prod": prod()
    elif cmd == "report": report()
    elif cmd == "run":
        key = open(B + os.environ.get("KEYFILE", "surplus-fifth-key")).read().split()[-1]
        models = sys.argv[2].split(","); runs = int(sys.argv[3]) if len(sys.argv) > 3 else 2
        fs = sorted(glob.glob(D + "captured/*.json"))[:int(os.environ.get("LIMIT", "4"))]
        jobs = [(m, f, k, key) for k in range(1, runs + 1) for f in fs for m in models]
        with ThreadPoolExecutor(int(os.environ.get("PAR", "6"))) as ex: list(ex.map(run_one, jobs))
        print("bezahlt %.4f $ (Limit %.2f $), uebersprungen %s" % (spent[0] / 1e6, BUDGET / 1e6, dict(skipped)))
        report()
