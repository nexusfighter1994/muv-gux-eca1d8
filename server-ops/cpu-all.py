# CPU per program type including processes that end during the measurement; usage: cpuall.py <seconds>
import os,time,re,collections,sys
T=float(sys.argv[1]); info={}; last={}; first={}; par={}; t0=time.time(); known=set(p for p in os.listdir("/proc") if p.isdigit())
def ps(p):
    s=open(f"/proc/{p}/stat").read(); f=s[s.rindex(")")+2:].split(); return int(f[1]),(int(f[11])+int(f[12]))/100,int(f[16]),f[19]
def cl(p): return open(f"/proc/{p}/cmdline","rb").read().replace(b"\0",b" ").decode("utf-8","replace")[:9000]
st0=[int(x) for x in open("/proc/stat").readline().split()[1:]]
n=0
while time.time()-t0<T:
    for p in os.listdir("/proc"):
        if not p.isdigit(): continue
        try: pp,c,ni,start=ps(p)
        except Exception: continue
        k=(p,start)
        if k not in first:
            first[k]=c if (p in known and n==0) else 0.0
        last[k]=c; par[p]=(pp,k)
        q=info.get(k)
        if q is None or (n<999 and q[2]<2):
            try: info[k]=(cl(p),ni,(q[2] if q else 0)+1)
            except Exception: info.setdefault(k,("",ni,9))
    n+=1; time.sleep(.25)
el=time.time()-t0; st1=[int(x) for x in open("/proc/stat").readline().split()[1:]]
d=[b-a for a,b in zip(st0,st1)]; tot=sum(d[:8])
print("user %.0f nice %.0f sys %.0f idle %.0f iowait %.0f irq %.0f softirq %.0f steal %.0f Prozent | %d Durchlaeufe"%(*[100*x/tot for x in d[:8]],n))
def g(k):
    c=info[k][0]; p=k[0]
    pc=""
    if p in par:
        q=par.get(str(par[p][0])); pc=info.get(q[1],("",))[0] if q else ""
    exe=os.path.basename(c.split(" ")[0]) if c else "kernel"
    if "render.mjs" in c: return "Remotion node"
    if "/remotion-engine/" in c.split(" ")[0]:
        m=re.search(r"--type=([\w-]+)",c); fam="Remotion" if ("--headless=old" in c or "--headless=old" in pc) else "Hyperframes"
        if "chrome" not in exe: return "Remotion "+exe[:14]
        return f"{fam} {m[1] if m else 'main'}"
    if exe.startswith("ffmpeg"):
        for a,b in (("vf-sfx","sfx"),("/chunk-fx-","chunk-fx"),("/chunk-layers-","layers"),("libx264","x264"),("palettegen","palette"),("prores","prores"),("select=","select"),("showinfo","showinfo"),("-f null","null"),("rawvideo","raw"),(".png","png"),(".jpg","jpg"),(".wav","wav"),("pcm_","pcm"),("aac","aac"),("-c copy","copy")):
            if a in c: return "ffmpeg "+b
        return "ffmpeg sonst"
    if exe.startswith("python"):
        m=re.search(r"([\w./-]+\.py)|(-m [\w.]+)",c); return "py "+(os.path.basename(m[0]) if m else c[:40])
    if exe.startswith(("chrom","google-chrome")): return "Chrome andere"
    if exe=="node.real" or exe=="node":
        m=re.search(r"([\w.-]+\.(mjs|cjs|js))",c); return "node "+(m[1] if m else c[10:40])
    return exe[:22]
R=collections.Counter(); N=collections.Counter()
for k in last: x=g(k); R[x]+=max(0,last[k]-first[k]); N[x]+=1
print("erfasst %.1f Kerne"%(sum(R.values())/el))
for x,v in R.most_common(int(sys.argv[2]) if len(sys.argv)>2 else 30): print("%6.2f  %4d  %s"%(v/el,N[x],x))
