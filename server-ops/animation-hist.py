import sqlite3,collections,time,datetime
d=sqlite3.connect("file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro",uri=True,timeout=20)
now=time.time(); ts=lambda s: datetime.datetime.fromisoformat(str(s).replace("Z","+00:00")).timestamp()
m=d.execute("select max(rowid) from provider_call_timings").fetchone()[0]
r=d.execute("select completed_at,wall_seconds,operation,outcome from provider_call_timings where rowid>? and resource_key='frameshift' and completed_at is not null",(m-600000,)).fetchall()
n=collections.Counter(); g=collections.Counter(); w=collections.Counter(); mn=min(ts(x[0]) for x in r)
for c,s,o,u in r:
    k=int((now-ts(c))//21600); n[k]+=1; w[k]+=float(s or 0)
    if float(s or 0)>1100: g[k]+=1; w[(k,1)]+=float(s)
print("Animationen je 6 h zurueck: Zahl, davon ueber 1100 s, Anteil dieser an der Platzzeit")
for k in sorted(n): print("  vor %3d h: %4d, %3d lang, %2.0f %%"%(k*6,n[k],g[k],100*w[(k,1)]/max(1,w[k])))
h=collections.Counter(int(float(x[1] or 0)//60) for x in r if float(x[1] or 0)>600); print("Minuten der langen:",sorted(h.items()))
