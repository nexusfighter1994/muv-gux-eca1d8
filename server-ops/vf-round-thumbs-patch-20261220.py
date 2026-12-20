# Adds the THUMBNAILS line to claude-watch/vf-round.py (owner 2026-12-20: thumbnails must always be made). Idempotent.
p = "/opt/aufsetzen/claude-watch/vf-round.py"
s = open(p, encoding="utf-8").read()
a = 'print("PROBLEM " + " ; ".join(prob) if prob else "PROBLEME keine")\n'
if "THUMBNAILS" in s:
    print("unchanged")
    raise SystemExit(0)
assert s.count(a) == 1, "anchor"
b = '''# 6 thumbnails (owner 20.12.2026: "die thumbnails ... muessen irgendwie immer generiert werden"): vf-thumb-autofix.py (cron)
# regenerates finished videos with < 3; report what it did since the last round and what is still short after 3 h
try:
    _ts = json.load(open("/opt/aufsetzen/claude-watch/vf-thumb-autofix.state.json"))
    _lf = "/var/log/vf-thumb-autofix.log"
    _cut = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(since))
    _lg = [l for l in open(_lf) if l[:20] >= _cut] if os.path.exists(_lf) else []
    _ok = [l.split()[1] for l in _lg if " now has " in l]
    _go = [l.split()[1] for l in _lg if "regenerate try" in l]
    _old = [r[0][:8] for r in db.execute(
        "select q.id from queue_jobs q join pipeline_jobs p on p.job_id=q.id where q.status='completed' and q.completed_at >= ? "
        "and q.completed_at <= ? and json_array_length(coalesce(p.thumbnails_json,'[]')) < 3 "
        "and lower(coalesce(json_extract(q.payload_json,'$.generateThumbnail'),'true')) not in ('0','false')",
        (iso(now - 14 * 86400), iso(now - 3 * 3600)))]
    if _ok or _go or _old or _ts.get("gaveUp"):
        print("THUMBNAILS nachgereicht %s | neu angestossen %d | fehlen noch (>3 h): %s" % (",".join(_ok) or "-", len(_go), ",".join(_old) or "-"))
    if _ts.get("gaveUp"):
        prob.append("Thumbnails fehlen trotz 4 Versuchen: " + ",".join(_ts["gaveUp"]))
    if now - _ts.get("at", 0) > 1800:
        prob.append("vf-thumb-autofix laeuft nicht (Cron)")
except Exception as _e:
    print("THUMBNAILS nicht lesbar: %s" % type(_e).__name__)
'''
s = s.replace(a, b + a)
open(p, "w", encoding="utf-8").write(s)
print("patched")
