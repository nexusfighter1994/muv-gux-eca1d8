# Read-only (2026-12-22): disk latency, who dirties pages, fsync time, cgroup writes. usage: io.py [seconds]
import os,time,collections,re,sys,glob
T=float(sys.argv[1]) if len(sys.argv)>1 else 20
def ds(): return next(list(map(int,l.split()[3:14])) for l in open("/proc/diskstats") if l.split()[2]=="vda")
def io():
    o={}
    for p in os.listdir("/proc"):
        if p.isdigit():
            try:
                t=open(f"/proc/{p}/io").read(); w=int(re.search(r"^write_bytes: (\d+)",t,re.M)[1]); r=int(re.search(r"^read_bytes: (\d+)",t,re.M)[1])
                c=open(f"/proc/{p}/cmdline").read().replace("\0"," ")[:160] or "["+open(f"/proc/{p}/comm").read().strip()+"]"; o[p]=(w,r,c)
            except Exception: pass
    return o
def cg():
    o={}
    for f in glob.glob("/sys/fs/cgroup/**/io.stat",recursive=True):
        try: t=open(f).read()
        except OSError: continue
        m=re.search(r"^25[0-9]:0 (.*)$",t,re.M)
        if m: o[os.path.dirname(f)[15:]]={k:int(v) for k,v in (x.split("=") for x in m[1].split())}
    return o
ps=lambda: {l.split()[0]:float(re.search(r"avg10=([\d.]+)",l)[1]) for l in open("/proc/pressure/io")}
D="/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/tmp/.vf-lat"
a,ia,ca=ds(),io(),cg(); t=time.time(); lat=[]; f=open(D,"wb")
while time.time()-t<T:
    s=time.time(); f.write(b"x"*4096); f.flush(); os.fsync(f.fileno()); lat.append(time.time()-s); time.sleep(.2)
f.close(); os.unlink(D); b,ib,cb=ds(),io(),cg(); e=time.time()-t; x=[q-p for p,q in zip(a,b)]
print("Platte: lesen %.0f/s %.1f MB/s %.1f ms | schreiben %.0f/s %.1f MB/s %.1f ms | flush %s | belegt %.0f %% | PSI %s"%(x[0]/e,x[2]/2048/e,x[3]/max(1,x[0]),x[4]/e,x[6]/2048/e,x[7]/max(1,x[4]),"-",x[9]/e/10,ps()))
lat.sort(); print("fsync 4 KB: p50 %.0f ms p90 %.0f ms max %.0f ms (%d)"%(1e3*lat[len(lat)//2],1e3*lat[int(len(lat)*.9)],1e3*lat[-1],len(lat)))
g,r=collections.Counter(),collections.Counter()
for p,(w,rr,c) in ib.items():
    w0,r0=(ia[p][0],ia[p][1]) if p in ia else (0,0); k=re.sub(r"[0-9a-f-]{8,}|\d+","N",c)[:95]; g[k]+=w-w0; r[k]+=rr-r0
for n,z in (("Schreiber",g),("Leser",r)):
    print(n+":"); [print("  %.1f MB/s %s"%(v/1e6/e,k)) for k,v in z.most_common(8) if v>1e5]
print("Gruppen (echt auf der Platte):")
for v,k in sorted(((cb[k]["wbytes"]-ca[k]["wbytes"],k) for k in cb if k in ca),reverse=True)[:7]: print("  %.1f MB/s %.0f/s %s"%(v/1e6/e,(cb[k]["wios"]-ca[k]["wios"])/e,k[-60:]))
