# Read-only (2026-12-22): frame buffers of the browsers in the container that live in files on the disk or in /dev/shm (deleted but mapped), per program.
import os,re,collections
g=collections.defaultdict(dict); n=collections.defaultdict(set)
def kind(c,p):
    if "puppeteer_dev_chrome_profile" in c: return "Hyperframes"   # it uses Remotion's browser file: ask this first
    if "/.remotion/" in c: return "Remotion"
    return re.sub(r".*/","",c.split(" ")[0])[:24]
cmd={}
for p in os.listdir("/proc"):
    if p.isdigit():
        try: cmd[p]=(open("/proc/%s/cmdline"%p,"rb").read().replace(b"\0",b" ").decode("utf-8","replace"),open("/proc/%s/stat"%p).read().rsplit(")",1)[1].split()[1])
        except Exception: pass
def full(p):
    c,pp=cmd[p]
    a=c
    for _ in range(5):
        if pp not in cmd: break
        c,pp=cmd[pp]; a+=" "+c
    return a
for p in cmd:
    if "chrome" not in cmd[p][0]: continue
    try: fds=os.listdir("/proc/%s/fd"%p)
    except Exception: continue
    k=kind(full(p),p)
    for f in fds:
        try:
            l=os.readlink("/proc/%s/fd/%s"%(p,f))
            if "(deleted)" not in l or not ("hromium" in l or "oogle" in l or "/shm" in l): continue
            s=os.stat("/proc/%s/fd/%s"%(p,f)); d=re.sub(r"/[^/]*$","",l); g[(k,d)][s.st_ino]=s.st_blocks*512; n[(k,d)].add(p)
        except Exception: continue
for k,v in sorted(g.items(),key=lambda i:-sum(i[1].values())): print("%-14s %-22s %5d Dateien %7.0f MB in %d Prozessen"%(k[0],k[1],len(v),sum(v.values())/1e6,len(n[k])))
