# Read-only (2026-12-22): how long the last finished videos sat before their first segment, made segments, and sat after the last one,
# plus the longest steps in the last part. usage: video-phases.py [videos] [hours]
import sqlite3,sys,time,datetime,collections,re
N=int(sys.argv[1]) if len(sys.argv)>1 else 30; H=float(sys.argv[2]) if len(sys.argv)>2 else 24
d=sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro",uri=True,timeout=20); d.row_factory=sqlite3.Row
ts=lambda s: None if s is None else (s/1000 if s>1e11 else s) if isinstance(s,(int,float)) else datetime.datetime.fromisoformat(str(s).replace("Z","+00:00")).timestamp()
q=[r[1] for r in d.execute("pragma table_info(queue_jobs)")]; S=next(c for c in q if c in("started_at","startedAt")); E=next(c for c in q if c in("completed_at","finished_at","ended_at"))
jobs=[dict(r) for r in d.execute(f"select id,{S} s,{E} e from queue_jobs where status in ('succeeded','completed','done') and {E} is not null order by {E} desc limit ?",(N,))]
sc=[r[1] for r in d.execute("pragma table_info(segments)")]; sc_done=next((c for c in ("completed_at","rendered_at","finished_at","updated_at") if c in sc),None); key="job_id" if "job_id" in sc else None
rows=[]; now=time.time()
for j in jobs:
    s,e=ts(j["s"]),ts(j["e"]); 
    if not s or now-e>H*3600: continue
    n=d.execute("select count(*) from segments where "+("job_id=?" if key else "chunk_id like ?||'-chunk-%'"),(j["id"],)).fetchone()[0]
    ev=d.execute("select min(ts),max(ts) from events where job_id=? and segment_id is not null",(j["id"],)).fetchone(); a,b=ts(ev[0]),ts(ev[1])
    cr=d.execute("select max(ts) from events where job_id=? and step='chunkRender'",(j["id"],)).fetchone()[0]; fa=d.execute("select min(ts) from events where job_id=? and step='finalAssembly'",(j["id"],)).fetchone()[0]
    rows.append((j["id"][:8],n,(a or s)-s,(b or e)-(a or s),(ts(cr) or e)-(b or e),e-(ts(fa) or e),e-s,e))
print("video     Seg  vorher  Segmente  Kapitel  Endmontage  gesamt (min)")
for r in rows: print("%s %4d  %5.0f   %5.0f    %5.0f     %5.0f     %5.0f   fertig %s"%(r[0],r[1],r[2]/60,r[3]/60,r[4]/60,r[5]/60,r[6]/60,time.strftime("%H:%M",time.gmtime(r[7]))))
if rows:
    t=[sum(r[i] for r in rows)/60 for i in (2,3,4,5,6)]; print("Summe min: vorher %.0f, Segmente %.0f, Endmontage %.0f, gesamt %.0f -> Anteile %.0f / %.0f / %.0f %%"%(t[0],t[1],t[3],t[4],100*t[0]/t[4],100*t[1]/t[4],100*t[3]/t[4]))
