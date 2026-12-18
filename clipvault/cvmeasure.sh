# usage: [CV_CONTAINER=<name>] cvmeasure.sh <since ISO Z>   (host side; reads the ClipVault container log)
SINCE="$1"
date -u +%H:%M:%SZ
docker logs --since "$SINCE" "${CV_CONTAINER:-aufsetzen-clipvault}" > /tmp/cvm.log 2>&1
python3 - <<'EOF'
import re, collections
cnt = collections.Counter(); last = None; reasons = collections.Counter(); att = collections.Counter()
for line in open("/tmp/cvm.log", errors="replace"):
    m = re.match(r"^\d{4}-\d\d-\d\d (\d\d:\d\d)", line)
    if m: last = m.group(1)
    if last is None: continue
    if "POST /api/scrape/youtube-search" in line and "200 OK" in line: cnt[(last, "s")] += 1
    elif "completed successfully" in line: cnt[(last, "ok")] += 1
    elif re.search(r"failed after \d+ proxy attempt", line):
        cnt[(last, "fail")] += 1
        r = re.search(r"\(([A-Z_]+)\)", line); reasons[r.group(1) if r else "?"] += 1
    elif '"POST /api/download HTTP' in line: cnt[(last, "new")] += 1
    elif "failed on proxy attempt" in line:
        r = re.search(r", ([A-Z_]+)\): (.{0,110})", line)
        if r: att[(r.group(1), re.sub(r"\[youtube\] [\w-]{11}: ", "", r.group(2))[:80])] += 1
print("min  search_ok  dl_ok  dl_failed  new_dl")
tot = collections.Counter()
for m in sorted({k[0] for k in cnt}):
    print(m, cnt[(m, "s")], cnt[(m, "ok")], cnt[(m, "fail")], cnt[(m, "new")])
    for k in ("s", "ok", "fail", "new"): tot[k] += cnt[(m, k)]
d = tot["ok"] + tot["fail"]
print("TOTAL searches %d | downloads ok %d, failed %d -> success %s" % (tot["s"], tot["ok"], tot["fail"], ("%d %%" % round(100 * tot["ok"] / d)) if d else "-"))
print("task failure reasons:", reasons.most_common(6))
print("attempt errors:", att.most_common(6))
EOF
