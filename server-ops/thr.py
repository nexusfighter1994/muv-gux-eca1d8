import os, sys, time
pid=int(sys.argv[1]); secs=float(sys.argv[2]) if len(sys.argv)>2 else 10
def snap():
    out={}
    for t in os.listdir("/proc/%d/task" % pid):
        try:
            run, wait, n = open("/proc/%d/task/%s/schedstat" % (pid,t)).read().split()
            comm=open("/proc/%d/task/%s/comm" % (pid,t)).read().strip()
            st=open("/proc/%d/task/%s/stat" % (pid,t)).read().rsplit(")",1)[1].split()
            out[t]=(int(run),int(wait),int(n),comm,st[0],st[16])
        except Exception:
            pass
    return out
a=snap(); time.sleep(secs); b=snap()
rows=[]
for t,v in b.items():
    if t in a:
        rows.append(((v[0]-a[t][0])/1e9,(v[1]-a[t][1])/1e9,v[2]-a[t][2],t,v[3],v[4],v[5]))
rows.sort(reverse=True)
print("threads", len(b), "| total run %.2f s, runqueue wait %.2f s in %.0f s" % (sum(r[0] for r in rows), sum(r[1] for r in rows), secs))
for r in rows[:8]:
    print("  tid %s %-16s state %s nice %s run %.2f s wait %.2f s switches %d" % (r[3], r[4], r[5], r[6], r[0], r[1], r[2]))
