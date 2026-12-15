# read-only: CPU time per program from one fast kernel call (all processes, also short ones), 45 s
import ctypes,time,collections,subprocess,json,os
nt=ctypes.windll.ntdll
class US(ctypes.Structure): _fields_=[("L",ctypes.c_ushort),("M",ctypes.c_ushort),("B",ctypes.c_wchar_p)]
class P(ctypes.Structure): _fields_=[("next",ctypes.c_ulong),("thr",ctypes.c_ulong),("r",ctypes.c_longlong*3),("create",ctypes.c_longlong),("user",ctypes.c_longlong),("kern",ctypes.c_longlong),("name",US),("prio",ctypes.c_long),("pid",ctypes.c_void_p),("ppid",ctypes.c_void_p)]
buf=ctypes.create_string_buffer(16*1048576); ln=ctypes.c_ulong()
def snap():
    if nt.NtQuerySystemInformation(5,buf,len(buf),ctypes.byref(ln)): return {}
    o={}; off=0; base=ctypes.addressof(buf)
    while True:
        p=P.from_address(base+off); pid=p.pid or 0
        o[(pid,p.create)]=(p.name.B or "System",p.user/1e7,p.kern/1e7,p.ppid or 0)
        if not p.next: break
        off+=p.next
    return o
def cmds():
    r=subprocess.run(["powershell","-NoProfile","-Command","Get-CimInstance Win32_Process -Filter \"Name like 'python%' or Name='node.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],capture_output=True,text=True,encoding="utf-8",errors="replace").stdout
    try: j=json.loads(r)
    except Exception: return {}
    return {x["ProcessId"]:x["CommandLine"] or "" for x in (j if isinstance(j,list) else [j])}
C=cmds(); first=snap(); base={k:(v[1],v[2]) for k,v in first.items()}; last=dict(first); t0=time.time(); tc=t0
while time.time()-t0<45:
    time.sleep(0.15)
    for k,v in snap().items(): last[k]=v
C2=cmds(); C2.update(C); w=time.time()-t0; U=collections.Counter(); N=collections.Counter(); idle=0
def lab(k,v):
    n=v[0]; l=n.lower()
    if l.startswith("python") or l=="node.exe":
        c=C2.get(k[0]); 
        if not c: return n+" (kurzlebig, Elternprozess: "+next((x[0] for q,x in last.items() if q[0]==v[3]),"?")+")"
        parts=[x.strip('"') for x in c.replace('"',' ').split()]; a=next((x for x in parts if x.lower().endswith((".py",".pyw",".mjs",".cjs",".js"))),None)
        return n+" "+("/".join(a.replace("\\","/").split("/")[-3:]) if a else " ".join(parts[1:4])[:60])
    return n
for k,v in last.items():
    b=base.get(k,(0,0)); d=v[1]-b[0]+v[2]-b[1]
    if k[0]==0: idle+=d; continue
    L=lab(k,v); U[L]+=d/w; N[L]+=1
n=os.cpu_count(); s=sum(U.values()); print("Home: %d Threads | erfasst %.1f Threads (%.0f %%) | Leerlauf laut System %.1f"%(n,s,100*s/n,idle/w))
for L,c in U.most_common(18): print("  %5.2f  %4.1f %%  (%3d Prozesse)  %s"%(c,100*c/n,N[L],L))
