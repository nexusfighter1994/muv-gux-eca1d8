# Read-only (2026-12-22): AI answer times by step and provider from the container log; finds free providers that are far slower than the rest on one step.
# usage: slow-answers.py [minutes]
import re,subprocess,collections,sys
p=subprocess.Popen(["docker","logs","--since",(sys.argv[1] if len(sys.argv)>1 else "180")+"m","aufsetzen-vidforge"],stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
g=collections.defaultdict(lambda:collections.defaultdict(list)); hosts={"inference.freepi.ai":"freepi","api.surplusintelligence.ai":"surplus","api.eu.munito.ai":"munito","api.numes.ai":"numes","api.tokenrouter.com":"tokenr","api.megaseek.dev":"megas","api.sandbase.ai":"sandb","console.tenstorrent.com":"tenst","api.openference.com":"openf","zro.moonmath.ai":"zro"}
for raw in p.stdout:
    if b'"provider request"' not in raw: continue
    s=raw.decode("utf-8","replace"); t=re.search(r'"durationMs":(\d+)',s); u=re.search(r'"url":"https?://([^/"]+)',s); c=re.search(r'\\"content\\":(?:\[\{\\"type\\":\\"text\\",\\"text\\":)?\\"(.{0,70})',s)
    if not t or not u or u[1] not in hosts or '"status":200' not in s: continue
    g[re.sub(r'\\+n.*','',c[1])[:62] if c else "?"][hosts[u[1]]].append(int(t[1])/1000)
q=lambda v,f: sorted(v)[min(len(v)-1,int(len(v)*f))]
tot=lambda x: sum(sum(v) for v in x.values())
for k,x in sorted(g.items(),key=lambda i:-tot(i[1]))[:16]:
    a=[t for v in x.values() for t in v]; print("%-62s n %4d Summe %4.0f min, ueber 60 s: %3.0f min, ueber 90 s: %3.0f min"%(k,len(a),sum(a)/60,sum(t-60 for t in a if t>60)/60,sum(t-90 for t in a if t>90)/60)); print("      "+"  ".join("%s %d: %.0f/%.0f"%(h,len(v),q(v,.5),q(v,.9)) for h,v in sorted(x.items(),key=lambda i:-len(i[1]))))
