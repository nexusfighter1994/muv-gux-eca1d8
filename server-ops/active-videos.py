import sqlite3,collections,datetime,time
d=sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro",uri=True,timeout=20)
now=datetime.datetime.now(datetime.timezone.utc)
def ago(t): 
    try: return (now-datetime.datetime.fromisoformat(str(t).replace("Z","+00:00"))).total_seconds()/60
    except Exception: return -1
Q=d.execute("select id,status,started_at from queue_jobs where status not in ('completed','failed','cancelled','canceled') and started_at is not null").fetchall()
print(collections.Counter(x[0] for x in d.execute("select status from queue_jobs where status not in ('completed','failed','cancelled','canceled')")))
sc=[r[1] for r in d.execute("pragma table_info(segments)")]; cc=[r[1] for r in d.execute("pragma table_info(chunks)")]
me=d.execute("select max(rowid) from events").fetchone()[0]; mm=d.execute("select max(rowid) from provider_call_timings").fetchone()[0]
run=collections.defaultdict(collections.Counter)
for j,r,s in d.execute("select job_id,resource_key,started_at from provider_call_timings where rowid>? and outcome='running'",(mm-60000,)): run[j][r]+=1
for i,s,t in sorted(Q,key=lambda x:x[2]):
    if s in("queued",): continue
    st=collections.Counter(x[0] for x in d.execute("select s.status from segments s join chunks c on s.chunk_id=c.id where c.job_id=?",(i,))) if "chunk_id" in sc else {}
    cs=collections.Counter(x[0] for x in d.execute("select status from chunks where job_id=?",(i,)))
    e=d.execute("select ts,step,message from events where rowid>? and job_id=? order by rowid desc limit 1",(me-60000,i)).fetchone() or ("","","")
    print(i[:8],s,"%.0f min"%ago(t),"| Seg",dict(st),"| Kap",dict(cs),"|",dict(run.get(i,{})),"| %.0f min:"%ago(e[0]),e[1],(e[2] or "")[:70])
