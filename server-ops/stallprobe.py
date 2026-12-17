#!/usr/bin/env python3
"""stallprobe.py (2026-12-17): read-only sampler of the VidForge API main thread from /proc, for a stall at a known time.
Every 100 ms: thread state, CPU ticks, wchan, current syscall (name + fd -> file).
Usage: stallprobe.py <start HH:MM:SS UTC> <seconds> <out file>"""
import os, sys, time, datetime, subprocess

start, secs, out = sys.argv[1], float(sys.argv[2]), sys.argv[3]
ps = subprocess.run(["ps", "-eo", "pid,args"], capture_output=True, text=True).stdout.splitlines()
pid = next(int(l.split()[0]) for l in ps if "node.real" in l and "dist/index.mjs" in l)
today = datetime.datetime.now(datetime.timezone.utc).date()
t0 = datetime.datetime.combine(today, datetime.time.fromisoformat(start), tzinfo=datetime.timezone.utc).timestamp()
while time.time() < t0:
    time.sleep(min(1.0, t0 - time.time()))
NAMES = {0: "read", 1: "write", 3: "close", 4: "stat", 7: "poll", 9: "mmap", 10: "mprotect", 11: "munmap", 17: "pread64",
         18: "pwrite64", 23: "select", 74: "fsync", 75: "fdatasync", 87: "unlink", 202: "futex", 232: "epoll_wait",
         257: "openat", 262: "newfstatat", 281: "epoll_pwait", 228: "clock_gettime"}
base = "/proc/%d/task/%d/" % (pid, pid)
with open(out, "w") as f:
    f.write("pid %d\n" % pid)
    end = time.time() + secs
    while time.time() < end:
        ts = time.time()
        try:
            st = open(base + "stat").read().rsplit(")", 1)[1].split()
            state, ut, stt = st[0], int(st[11]), int(st[12])
            sc = open(base + "syscall").read().split()
            wchan = open(base + "wchan").read().strip() or "-"
            if sc and sc[0] not in ("running", "-1"):
                nr = int(sc[0]); fd = int(sc[1], 16) if len(sc) > 1 else -1
                target = ""
                if nr in (0, 1, 17, 18, 74, 75) and 0 <= fd < 100000:
                    try:
                        target = os.readlink("/proc/%d/fd/%d" % (pid, fd))
                    except OSError:
                        target = "?"
                scs = "%s(%d)%s" % (NAMES.get(nr, str(nr)), fd, (":" + target) if target else "")
            else:
                scs = sc[0] if sc else "?"
            f.write("%.1f %s u%d s%d %s %s\n" % (ts, state, ut, stt, wchan, scs))
        except Exception as e:
            f.write("%.1f err %s\n" % (ts, e))
        time.sleep(max(0.0, 0.1 - (time.time() - ts)))
