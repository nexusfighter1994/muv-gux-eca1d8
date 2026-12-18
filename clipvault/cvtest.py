# Read-only connectivity test of ClipVault's active proxies, same targets and timeout as ClipVault's own
# _test_proxy_url (httpbin.org/ip, then api.ipify.org, 15 s). Writes nothing to ClipVault; prints no proxy URLs.
import asyncio, sqlite3, time, json, sys
import httpx
DB = "/app/data/app.db"
ids = sys.argv[1].split(",") if len(sys.argv) > 1 and sys.argv[1] else None
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=30)
if ids:
    q = "select id, proxy_url from proxies where id in (%s)" % ",".join("?" * len(ids))
    rows = con.execute(q, ids).fetchall()
else:
    rows = con.execute("select id, proxy_url from proxies where is_active=1").fetchall()
con.close()
sem = asyncio.Semaphore(60)
async def one(pid, url):
    async with sem:
        t0 = time.time()
        errs = []
        try:
            async with httpx.AsyncClient(proxy=url, timeout=15.0) as c:
                for u, f in (("https://httpbin.org/ip", "origin"), ("https://api.ipify.org?format=json", "ip")):
                    try:
                        r = await c.get(u)
                        r.raise_for_status()
                        if r.json().get(f):
                            return {"id": pid, "ok": True, "s": round(time.time() - t0, 1)}
                        errs.append("noField")
                    except Exception as e:
                        errs.append(type(e).__name__)
        except Exception as e:
            errs.append(type(e).__name__)
        return {"id": pid, "ok": False, "err": ";".join(errs), "s": round(time.time() - t0, 1)}
async def main():
    t0 = time.time()
    res = await asyncio.gather(*(one(i, u) for i, u in rows))
    out = "/tmp/cv-proxytest-%s.json" % ("retest" if ids else "all")
    json.dump(res, open(out, "w"))
    bad = [r for r in res if not r["ok"]]
    from collections import Counter
    print(json.dumps({"tested": len(res), "ok": len(res) - len(bad), "failed": len(bad), "secs": round(time.time() - t0),
                      "errors": Counter(r["err"] for r in bad).most_common(6), "file": out}))
asyncio.run(main())
