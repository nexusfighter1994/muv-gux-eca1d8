#!/usr/bin/env python3
"""Live price routing for VidForge's Surplus calls (2026-12-12, owner: "intelligentes routing damit wir immer die beste
rechenleistung für den schmalsten taler bekommen").  HOST side service (vf-llm-router.service).

Every POLL seconds it asks the Surplus marketplace for the best current discount of each quality-approved model. A request
with the URL prefix /min100 can never be served: it answers 404 with "Best listed discount ... is X%" and costs nothing.
From list price x (1 - X) x tokens of the step x quality factor / reliability it ranks the models per step and writes a short
plan to runtime/vf-llm-router.json, which surplus-model-keys v24 asks in front of the first paid leg. If this service stops,
the plan goes stale after 60 s and VidForge runs its old chain. Switch off: config "enabled": false (effective in seconds).
Keys are read from their private files and never printed.   Usage: llm-router.py [--once] [--report]"""
import json, math, os, re, sys, time, socket, threading, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
RT = os.environ.get("VF_RUNTIME", "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime")
PLAN, CONF, STATS = RT + "/vf-llm-router.json", RT + "/vf-llm-router-config.json", RT + "/vf-llm-router-stats.json"
LOG = os.environ.get("VF_ROUTER_LOG", "/var/log/vf-llm-router.log")
FLASH, LUNA, M1017 = "deepseek-v4.1-flash", "gpt-6-luna", "deepseek-v4.1-flash-1017"
# cost = list price of one call of that step in USD, from paid production calls (12.12. 15:35-16:50Z, 2,900 calls; the first
# values came from 42 test calls and put Luna 10-15 % too cheap, so it was picked when flash was cheaper).
# q = quality factor: 1.0 = like flash; >1 = the model must be that much cheaper to win. Measured deviation from the other
# models, frames / images: flash 0.74 / 0.58 (a second flash run 0.76 / 0.64), Luna 0.76 / 0.70, GLM 0.92 / 0.86, 1017 0.72 / 0.63.
# GLM 5.3 Flash is out (owner 12.12.2026: "ja ich wuerd glm auch raushaun"): 11 % of its ratings were 3+ points off, flash and Luna 5 %.
DEFAULT = {
    "enabled": True, "pollSec": 2, "oracleKey": "surplus-fifth-key",
    "keys": [["third", 98], ["ds1017", 95], ["fourth", 90], ["fifth", 80]],   # our paid keys and their account minimum discount
    "ownerFirst": {"model": M1017, "min": 95},                                 # owner 04.12.: 1017 first whenever its key has a seller
    "steps": {
        "brollSegmentScorerFrames": {FLASH: {"cost": .00372, "q": 1.0}, LUNA: {"cost": .00252, "q": 1.1}, M1017: {"cost": .00530, "q": 1.0}},
        "imageScorerCliProxy": {FLASH: {"cost": .00282, "q": 1.0}, LUNA: {"cost": .00197, "q": 1.1}, M1017: {"cost": .00305, "q": 1.0}},
        "*text": {LUNA: {"cost": .00060, "q": 1.0}},      # every other Luna-first step: same model, straight to the key with a seller
        "*flash": {FLASH: {"cost": .00300, "q": 1.0}},    # every other flash-first step: the same
    },
}
_gai = socket.getaddrinfo
socket.getaddrinfo = lambda h, *a, **k: [x for x in _gai(h, *a, **k) if x[0] == socket.AF_INET] or _gai(h, *a, **k)


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def config():
    c = dict(DEFAULT)
    c.update(load(CONF, {}) or {})
    return c


def parse_best(text):
    # 2026-12-17: Surplus changed the wording on 15.12. ~21:30Z ("Best estimated discount" -> "Best listed discount"); the old
    # pattern matched nothing from then on, the market stayed empty and the plan was off for ~41 h. One optional word now.
    m = re.search(r"Best (?:[A-Za-z]+ )?discount among the (\d+) offer\(s\)[^.]*? is ([\d.]+)%", text)
    return (float(m.group(2)), int(m.group(1))) if m else None


def ask_market(model, key):
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": "ok"}], "max_tokens": 65536}).encode()
    req = urllib.request.Request("https://api.surplusintelligence.ai/min100/v1/chat/completions", data=body,
                                 headers={"Authorization": "Bearer " + key, "Content-Type": "application/json", "User-Agent": "client/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            r.read(2000)
            return (100.0, 1)                       # somebody gives it away
    except urllib.error.HTTPError as e:
        return parse_best(e.read(3000).decode("utf8", "replace"))
    except Exception:
        return None


def pick_key(keys, minimum):
    """The strictest of our keys whose account minimum still lets this discount through."""
    ok = [k for k in keys if k[1] <= minimum]
    return max(ok, key=lambda k: k[1])[0] if ok else None


def asks_for(step, market, rel, conf):
    """Ranked asks for one step. Surplus always serves the best offer above the minimum we send, so a loose minimum never
    costs more; the minimum is only the break-even against the next best choice (12.12. check at 1 Hz: Luna's discount
    jumps between 73 and 97 %; with a tight limit a vanished peak sent the call to dearer flash instead of Luna at 84 %)."""
    floor = min(k[1] for k in conf["keys"])
    rows = []
    for model, c in step.items():
        best = market.get(model)
        if best is None or best < floor:
            continue
        ok, miss = rel.get(model, (1.0, 0.0))
        if ok < .5:
            continue                                # unreliable right now: leave it out until its window is clean again
        unit = c["cost"] * c["q"] / ok * (1 + .3 * miss)      # value-weighted cost of one call at 0 % discount
        rows.append((unit * max(.2, 100 - best) / 100, unit, model, c["cost"] * max(.2, 100 - best) / 100))
    rows.sort()
    out = []
    def add(r, minimum):
        m = min(99, max(floor, int(math.ceil(minimum - 1e-9))))
        a = {"model": r[2], "key": pick_key(conf["keys"], m), "min": m, "usd": round(r[3], 7)}
        if a["key"] and not any(x["model"] == a["model"] and x["min"] <= a["min"] for x in out):
            out.append(a)
    if not rows:
        return out
    if len(rows) == 1:
        add(rows[0], floor)
        return out
    first, second = rows[0], rows[1]
    add(first, 100 - 100 * second[0] / first[1])                       # the best value, as long as it beats the runner-up
    add(second, 100 - (100 - floor) * first[1] / second[1])            # the runner-up, as long as it beats the first at our floor
    add(first, floor)                                                  # the first again at the loosest price we accept
    return out[:3]


class Reliability:
    """Share of good answers and of market misses per step|model over the last ~15 min, from the module's own counters."""
    def __init__(self, window=900):
        self.window, self.hist = window, []

    def update(self, stats, now):
        if not stats or not isinstance(stats.get("byAsk"), dict):
            return
        if self.hist and (stats.get("since") != self.hist[-1][1].get("since")):
            self.hist = []                          # the API restarted: its counters began again
        if not self.hist or stats.get("at") != self.hist[-1][1].get("at"):
            self.hist.append((now, stats))
        while len(self.hist) > 2 and self.hist[1][0] < now - self.window:
            self.hist.pop(0)

    def rates(self, step):
        res = {}
        if not self.hist:
            return res
        new, old = self.hist[-1][1]["byAsk"], self.hist[0][1]["byAsk"] if len(self.hist) > 1 else {}
        agg = {}
        for k, v in new.items():
            kind, _, model = k.rpartition("|")
            if (kind in DEFAULT["steps"]) if step.startswith("*") else (kind != step):
                continue
            o, a = old.get(k, {}), agg.setdefault(model, [0, 0, 0])
            for i, f in enumerate(("ok", "fail", "market")):
                a[i] += max(0, v.get(f, 0) - o.get(f, 0))
        for m, (ok, fail, miss) in agg.items():
            good = ok / (ok + fail) if ok + fail >= 12 else 1.0
            res[m] = (good, miss / (ok + fail + miss) if ok + fail + miss >= 12 else 0.0)
        return res


def build(conf, market, rel, now):
    kinds = {}
    first = conf.get("ownerFirst") or {}
    strict_open = first and (market.get(first.get("model")) or 0) >= first.get("min", 101)
    if not strict_open:
        for step, models in conf["steps"].items():
            a = asks_for(models, market, rel.rates(step), conf)
            if a:
                kinds[step] = a
    return {"at": int(now * 1000), "enabled": bool(conf.get("enabled")), "ownerFirstOpen": bool(strict_open), "market": market, "kinds": kinds}


def write(path, obj):
    tmp = path + ".next"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def log(line):
    with open(LOG, "a") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ ", time.gmtime()) + line + "\n")


def main():
    once, seen, rel, last_log = "--once" in sys.argv, {}, Reliability(), 0
    with ThreadPoolExecutor(6) as pool:
        while True:
            t0, conf = time.time(), config()
            models = sorted({m for s in conf["steps"].values() for m in s} | {(conf.get("ownerFirst") or {}).get("model")} - {None})
            try:
                key = open(RT + "/" + conf["oracleKey"]).read().strip()
                for m, r in zip(models, pool.map(lambda m: ask_market(m, key), models)):
                    if r:
                        seen[m] = (t0, r[0])
                market = {m: round(x, 2) for m, (t, x) in seen.items() if t0 - t <= 30 and m in models}
                rel.update(load(STATS), t0)
                plan = build(conf, market, rel, time.time())
                write(PLAN, plan)
                if once:
                    print(json.dumps(plan, indent=1))
                    return
                if t0 - last_log >= 300:
                    last_log, s = t0, load(STATS, {}) or {}
                    log("market %s | %s | asks served %s handed-over %s no-plan %s" % (" ".join("%s %.1f" % (m, x) for m, x in market.items()),
                        " ; ".join("%s: %s" % (k, " > ".join("%s@%s" % (a["model"], a["min"]) for a in v)) for k, v in plan["kinds"].items()) or "1017 first",
                        s.get("served"), s.get("handedOver"), s.get("noPlan")))
            except Exception as e:
                log("error %s: %s" % (type(e).__name__, str(e)[:200]))
                if once:
                    raise
            time.sleep(max(.5, conf["pollSec"] - (time.time() - t0)))


if __name__ == "__main__":
    main()
