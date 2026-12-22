# Read-only (2026-12-22): which single processes (also short ones) write the most, with command and output file. usage: big-writers.py [seconds] [min MB]
import os,sys,time,re
S=float(sys.argv[1]) if len(sys.argv)>1 else 30; M=float(sys.argv[2]) if len(sys.argv)>2 else 20
seen={}; end=time.time()+S
while time.time()<end:
    for p in os.listdir("/proc"):
        if not p.isdigit(): continue
        try:
            io=open("/proc/%s/io"%p).read(); w=int(re.search(r"^write_bytes: (\d+)",io,re.M)[1]); c=int(re.search(r"cancelled_write_bytes: (\d+)",io)[1])
            st=open("/proc/%s/stat"%p).read().rsplit(")",1)[1].split(); key=(p,st[19])
            if key not in seen: seen[key]=[w,w,c,open("/proc/%s/cmdline"%p,"rb").read().replace(b"\0",b" ").decode("utf-8","replace")]
            else: seen[key][1]=w; seen[key][2]=c
        except Exception: continue
    time.sleep(0.25)
hz=os.sysconf("SC_CLK_TCK"); boot=float(open("/proc/uptime").read().split()[0]); now=time.time(); r=[]
for (p,start),(a,b,c,cmd) in seen.items():
    age=boot-int(start)/hz; d=b if age<=S+1 else b-a   # started during the window: everything it wrote
    if d/1e6>=M: r.append((d/1e6,p,round(age),c/1e6,cmd))
print("MB | pid | gestartet vor s | wieder geloescht MB | Befehl")
g={}
for d,p,age,c,cmd in sorted(r,reverse=True)[:26]:
    t=cmd.split(); print("%6.0f %8s %5d %5.0f  %s ... %s"%(d,p,age,c," ".join(re.sub(r".*/","",x) if x.startswith("/") else x for x in t[:14])[:120],t[-1][-110:] if t else ""))
