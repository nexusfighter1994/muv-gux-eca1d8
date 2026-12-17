#!/usr/bin/env python3
"""stallsum.py: summarize a stallprobe.py file. Prints each 2-s slice: share running / in syscalls, top syscall targets,
CPU ticks used (user+sys), and the totals for the whole capture."""
import sys, collections, datetime, re

rows = []
for line in open(sys.argv[1]):
    p = line.split()
    if len(p) < 6 or p[0] == "pid":
        continue
    try:
        rows.append((float(p[0]), p[1], int(p[2][1:]), int(p[3][1:]), p[4], " ".join(p[5:])))
    except ValueError:
        pass
if not rows:
    sys.exit("no samples")
tot = collections.Counter()
slices = collections.OrderedDict()
for ts, st, ut, stt, wchan, sc in rows:
    key = int(ts // 2 * 2)
    cat = "run" if sc == "running" else re.sub(r"\(\d+\)", "", sc)
    cat = re.sub(r":/data/projects/[^ ]+", ":/data/projects/...", cat)
    slices.setdefault(key, []).append((st, ut, stt, cat))
    tot[cat] += 1
print("samples %d, %s .. %s UTC" % (len(rows), datetime.datetime.utcfromtimestamp(rows[0][0]).strftime("%H:%M:%S"),
                                      datetime.datetime.utcfromtimestamp(rows[-1][0]).strftime("%H:%M:%S")))
print("TOTAL:", ", ".join("%s %d" % (k, v) for k, v in tot.most_common(8)))
prev = None
for key, s in slices.items():
    c = collections.Counter(x[3] for x in s)
    cpu = (s[-1][1] + s[-1][2]) - (s[0][1] + s[0][2])
    top = ", ".join("%s %d" % (k, v) for k, v in c.most_common(3))
    flag = "  <-- not idle" if c.get("epoll_pwait", 0) + c.get("epoll_wait", 0) == 0 else ""
    print("%s  n%2d cpu%4d  %s%s" % (datetime.datetime.utcfromtimestamp(key).strftime("%H:%M:%S"), len(s), cpu, top, flag))
