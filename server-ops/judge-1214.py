# 17.12.2026 owner: "Ja mach" (blind test of 1214 vs 1017 on complex text steps, I named ~0.10 $, hard limit 0.20 $).
# Cases: stored production calls caScenePlanner x5, pacingPlanner x3, segmentPlannerCombined x6 (text-compare-20261212,
# answers of both models already stored) + 2 captured visual plans (vp-compare-20261217, replayed here on both models).
# Two neutral judges (gpt-6-luna, grok-4.3) compare the two answers blind, in both orders (A/B swapped) against position bias.
# Every call goes to Surplus on key 5; no new call once the paid cost reaches BUDGET_MICRO. Keys are never printed.
import json, glob, os, re, sys, time, random, threading, statistics as st, collections, importlib.util
from concurrent.futures import ThreadPoolExecutor
os.environ.setdefault("SET", "text-compare-20261212")
spec = importlib.util.spec_from_file_location("r2", "/root/mc/rt-replay2.py"); r2 = importlib.util.module_from_spec(spec); spec.loader.exec_module(r2)
R = "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/"
T = R + "text-compare-20261212/"; V = R + "vp-compare-20261217/"; OUT = "/root/mc/r1217/judge/"
M14, M17 = "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017"
JUDGES = ["gpt-6-luna", "grok-4.3"]
BUDGET = int(os.environ.get("BUDGET_MICRO", "200000")); spent = [0]; lock = threading.Lock()
os.makedirs(OUT, exist_ok=True)


def cost_of(r):
    u = r.get("usage") or {}
    c = u.get("buyer_cost_micro")
    if c is None and r.get("topcost") is not None:
        c = r["topcost"] if r["topcost"] > 1 else r["topcost"] * 1e6
    return int(c or 0)


def paid_call(p, tries=2):
    r = {"status": 0, "err": "budget"}
    for i in range(tries):
        with lock:
            if spent[0] >= BUDGET: return {"status": 0, "err": "budget reached"}
        r = r2.call(p)
        with lock: spent[0] += cost_of(r)
        if r["status"] == 200 and (r.get("content") or "").strip(): return r
        if r["status"] == 404: break
        time.sleep(3)
    return r


def text_of(msg):
    c = msg.get("content")
    if isinstance(c, str): return c
    out = []
    for part in c or []:
        if isinstance(part, dict) and part.get("type") in ("text", "input_text"): out.append(part.get("text", ""))
        elif isinstance(part, dict): out.append("[image omitted]")
    return "\n".join(out)


def task_text(payload):
    return "\n\n".join("[%s]\n%s" % (m.get("role"), text_of(m)) for m in payload.get("messages", []))


def cases():
    out = []
    for f in sorted(glob.glob(T + "captured/call-*.json")):
        c = json.load(open(f))
        if c["kind"] not in ("caScenePlanner", "pacingPlanner", "segmentPlannerCombined"): continue
        a = {m: json.load(open(T + "replay/%s/%s" % (m, os.path.basename(f)))) for m in (M14, M17)}
        out.append({"id": os.path.basename(f)[5:-5], "kind": c["kind"], "task": task_text(c["payload"]),
                    "ans": {m: (a[m].get("content") or "") if a[m].get("status") == 200 else "" for m in a}})
    for f in sorted(glob.glob(V + "captured/call-*.json")):
        c = json.load(open(f)); cid = "visualPlannerDocs-" + os.path.basename(f)[5:7]
        ans = {}
        for m in (M14, M17):
            p = OUT + "vp-%s-%s.json" % (cid, m)
            if not os.path.exists(p):
                r = paid_call(dict(c["payload"], model=m)); json.dump(r, open(p, "w"))
            r = json.load(open(p)); ans[m] = (r.get("content") or "") if r.get("status") == 200 else ""
        out.append({"id": cid, "kind": "visualPlannerDocs", "task": task_text(c["payload"]), "ans": ans, "chunks": c.get("chunks")})
    return out


SYS = ("You are a strict, impartial reviewer. Two answers (A and B) were produced for the same task by an AI step in a video "
       "production pipeline. Judge only how well each answer follows the task's instructions, rules and output format, and how "
       "correct and useful its content is for the task. Do not reward length for its own sake. Do not favour an answer because of "
       "its position (A or B).")


def judge(args):
    case, judge_model, order = args
    p = OUT + "j-%s-%s-%s.json" % (case["id"], judge_model, order)
    if os.path.exists(p) and json.load(open(p)).get("verdict"): return
    a, b = (M14, M17) if order == "14first" else (M17, M14)
    user = ("TASK (the instructions the AI step received):\n<<<\n%s\n>>>\n\nANSWER A:\n<<<\n%s\n>>>\n\nANSWER B:\n<<<\n%s\n>>>\n\n"
            "Return only JSON: {\"a\":{\"compliance\":0-10,\"quality\":0-10},\"b\":{\"compliance\":0-10,\"quality\":0-10},"
            "\"better\":\"A\"|\"B\"|\"tie\",\"reason\":\"one short sentence\"}") % (case["task"], case["ans"][a], case["ans"][b])
    payload = {"model": judge_model, "messages": [{"role": "system", "content": SYS}, {"role": "user", "content": user}],
               "max_tokens": 16384, "response_format": {"type": "json_object"}}
    r = paid_call(payload)
    v = None
    try: v = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", (r.get("content") or "").strip()))
    except Exception: v = None
    json.dump({"case": case["id"], "judge": judge_model, "order": order, "A": a, "B": b, "verdict": v, "status": r.get("status"),
               "cost": cost_of(r), "err": r.get("err")}, open(p, "w"))


def report(cs):
    pref = collections.Counter(); score = collections.defaultdict(lambda: collections.defaultdict(list)); per = collections.defaultdict(collections.Counter)
    for c in cs:
        for jm in JUDGES:
            for order in ("14first", "17first"):
                p = OUT + "j-%s-%s-%s.json" % (c["id"], jm, order)
                if not os.path.exists(p): continue
                j = json.load(open(p)); v = j.get("verdict")
                if not isinstance(v, dict): continue
                for side, m in (("a", j["A"]), ("b", j["B"])):
                    try:
                        score[m]["compliance"].append(float(v[side]["compliance"])); score[m]["quality"].append(float(v[side]["quality"]))
                    except Exception: pass
                w = str(v.get("better", "")).strip().upper()[:3]
                win = j["A"] if w == "A" else j["B"] if w == "B" else "tie"
                pref[win] += 1; per[c["kind"]][win] += 1
    print("Urteile gesamt: 1214 besser %d | 1017 besser %d | gleich %d" % (pref[M14], pref[M17], pref["tie"]))
    for m in (M14, M17):
        print("  %-26s Regeltreue %.2f | Qualitaet %.2f (n %d)" % (m, st.mean(score[m]["compliance"] or [0]), st.mean(score[m]["quality"] or [0]), len(score[m]["quality"])))
    for k, c in sorted(per.items()):
        print("  %-24s 1214 %d | 1017 %d | gleich %d" % (k, c[M14], c[M17], c["tie"]))
    for c in cs:
        if c["kind"] == "visualPlannerDocs":
            for m in (M14, M17):
                n = None
                try:
                    j = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", c["ans"][m].strip())); n = len(j.get("video_plan") or [])
                except Exception: n = "JSON kaputt" if c["ans"][m] else "leer"
                print("  %s %s: Abschnitte geplant %s von %s" % (c["id"], m[-4:], n, c.get("chunks")))
        empty = [m[-4:] for m in (M14, M17) if not c["ans"][m].strip()]
        if empty: print("  %s: leere Antwort von %s" % (c["id"], ",".join(empty)))
    print("bezahlt %.4f $ (Limit %.2f $)" % (spent[0] / 1e6, BUDGET / 1e6))


if __name__ == "__main__":
    cs = cases()
    jobs = [(c, jm, o) for c in cs for jm in JUDGES for o in ("14first", "17first") if c["ans"][M14].strip() and c["ans"][M17].strip()]
    random.seed(17); random.shuffle(jobs)
    with ThreadPoolExecutor(int(os.environ.get("PAR", "8"))) as ex: list(ex.map(judge, jobs))
    report(cs)
