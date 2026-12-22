# Read-only (2026-12-22): when 50 / 80 / 95 / 100 % of a finished video's segments were ready and what the last ones waited for.
# usage: segment-tail.py [videos] [offset]
import sqlite3,sys,time,datetime,collections
N=int(sys.argv[1]) if len(sys.argv)>1 else 20; OFF=int(sys.argv[2]) if len(sys.argv)>2 else 0
d=sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro",uri=True,timeout=20)
ts=lambda s: None if s is None else (s/1000 if s>1e11 else s) if isinstance(s,(int,float)) else datetime.datetime.fromisoformat(str(s).replace("Z","+00:00")).timestamp()
q=[r[1] for r in d.execute("pragma table_info(queue_jobs)")]; E=next(c for c in q if c in("completed_at","finished_at","ended_at"))
jobs=d.execute(f"select id from queue_jobs where status in ('succeeded','completed','done') and {E} is not null order by {E} desc limit ? offset ?",(N,OFF)).fetchall()
TY=next(c for c in ('segment_type','type','kind') if c in [r[1] for r in d.execute('pragma table_info(segments)')])
tot=collections.defaultdict(lambda:[0,0.0,0.0,0.0]); late=collections.Counter(); print("video     Seg |  50 %   80 %   95 %  100 % (min nach dem ersten) | Arten der letzten 5 %")
for (j,) in jobs:
    ty=dict(d.execute("select s.id,s."+TY+" from segments s join chunks c on c.id=s.chunk_id where c.job_id=?",(j,)))
    last={}
    for s,op,t0,t1,w,rq,rk in d.execute("select segment_id,operation,started_at,completed_at,wall_seconds,queue_seconds,resource_key from provider_call_timings where job_id=? and segment_id is not null and completed_at is not null",(j,)):
        t=ts(t1); last.setdefault(s,[]).append((t,rk or "",op or "",float(rq or 0),float(w or 0)))
    seg=sorted((max(x[0] for x in v),s) for s,v in last.items() if s in ty)
    if len(seg)<10: continue
    a=seg[0][0]; k=len(seg); at=lambda f:(seg[min(k-1,int(k*f))][0]-a)/60
    end=seg[int(k*.95):]; art=collections.Counter(ty[s] for _,s in end); print("%s %4d | %5.0f  %5.0f  %5.0f  %5.0f | %s"%(j[:8],len(ty),at(.5),at(.8),at(.95),at(1),dict(art)))
    cut=seg[int(k*.8)][0]
    for t,s in end:
        late[ty[s]]+=1
        for t1,rk,op,rq,w in last[s]:
            if t1>cut: x=tot[(ty[s],rk,op[:34])]; x[0]+=1; x[1]+=rq/60; x[2]+=w/60; x[3]=max(x[3],(w+rq)/60)
print("\nSchritte der letzten 5 % nach der 80-%-Marke: Zahl, warten min, laufen min, laengster min")
for k,x in sorted(tot.items(),key=lambda i:-(i[1][1]+i[1][2]))[:16]: print("  %-62s %4d %6.0f %6.0f %5.0f"%(" ".join(k),x[0],x[1],x[2],x[3]))
