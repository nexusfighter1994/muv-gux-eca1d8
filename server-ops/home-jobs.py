import json,collections,time,sys
mins=float(sys.argv[1]) if len(sys.argv)>1 else 60; now=time.time(); J=[]
for l in open('/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-home-offload-timing.jsonl',errors='replace'):
    try: j=json.loads(l)
    except Exception: continue
    if now-j['t']<mins*60: J.append(j)
def med(v,p=.5): v=sorted(v); return v[min(len(v)-1,int(len(v)*p))] if v else 0
g=collections.defaultdict(list)
for j in J: g[str(j.get('result'))[:80]].append(j)
print(len(J),'Auftraege in',mins,'min')
for k,v in sorted(g.items(),key=lambda i:-len(i[1])):
    print('%5d %-60s total p50 %6.1f Summe %6.0f min | Eingang MB p50 %.1f p90 %.1f | Eingaenge p50 %d'%(len(v),k[:60],med([x.get('total',0) for x in v]),sum(x.get('total',0) for x in v)/60,med([x.get('in',0) for x in v])/1e6,med([x.get('in',0) for x in v],.9)/1e6,med([x.get('inputs',0) for x in v])))
ok=g.get('ok',[]); P=['prepare','health','check','upload','submit','render','download','verify']
print('ok-Phasen p50/p90/Anteil:',' '.join('%s %.1f/%.1f/%.0f%%'%(p,med([x.get(p) or 0 for x in ok]),med([x.get(p) or 0 for x in ok],.9),100*sum(x.get(p) or 0 for x in ok)/max(1,sum(x.get('total',0) for x in ok))) for p in P))
for k,v in g.items():
    if k!='ok' and len(v)>5:
        print(k[:60],{p:round(med([x.get(p) or 0 for x in v]),1) for p in P if any(x.get(p) for x in v)}); print('   Beispiel',json.dumps(v[-1])[:420])
