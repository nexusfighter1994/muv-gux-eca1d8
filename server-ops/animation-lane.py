import sqlite3,collections,time,datetime
d=sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro",uri=True,timeout=20)
m=d.execute("select max(rowid) from provider_call_timings").fetchone()[0]; now=time.time()
ts=lambda s: None if s is None else (s/1000 if s>1e11 else s) if isinstance(s,(int,float)) else datetime.datetime.fromisoformat(str(s).replace("Z","+00:00")).timestamp()
c=[x[1] for x in d.execute("pragma table_info(provider_call_timings)")]; print(d.execute("select * from provider_call_timings where resource_key='frameshift' and outcome='running' order by rowid desc limit 1").fetchone())
rows=[dict(zip(c,r)) for r in d.execute("select * from provider_call_timings where rowid>? and resource_key='frameshift' and outcome='running'",(m-40000,))]
print(len(rows),"laufend:")
for r in sorted(rows,key=lambda r:r["created_at"]): 
    s=ts(r["started_at"]); print("  %s %-28s Kap %s seit %s | angelegt vor %d s, gestartet vor %s, wartete %s"%(r["job_id"][:8],r["operation"][:28],str(r["chunk_id"])[-3:],"",now-ts(r["created_at"]),"-" if s is None else "%d s"%(now-s),r["queue_seconds"]))
