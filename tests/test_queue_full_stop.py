"""queue-full-stop-v1: patches the real bundle once, is idempotent, and the patched dispatcher stops at the limit (own in-memory database).
usage (container): python3 test_queue_full_stop.py <bundle index.mjs> [installer]"""
import re, runpy, subprocess, sys, tempfile
from pathlib import Path

bundle = Path(sys.argv[1]).read_text(encoding='utf-8'); M = runpy.run_path(sys.argv[2] if len(sys.argv) > 2 else str(Path(__file__).parents[1] / 'queue-full-stop-install.py'))
out = M['patch_node'](bundle); assert out.count(M['MARKER']) == 1; assert M['patch_node'](out) == out


def dispatcher(text):
    """The start function (between its two async functions) and the walk, cut out of the bundle."""
    at = text.index("SET status = 'running', started_at = @started_at, error = NULL"); a = text.rindex('async function ', 0, at); b = text.index('async function ', at)
    walk = re.search(r'let r=([\w$]+)\(\),n=null;for\(let o of r\)\{let i=await ([\w$]+)\(o\);if\(n\|\|=i\.startedJob,i\.stopDispatch\)break\}return n', text)
    return text[a:b], walk.group(0), re.match(r'async function ([\w$]+)', text[a:]).group(1), walk.group(1), walk.group(2), re.search(r"([\w$]+)\.prepare\(`UPDATE queue_jobs\s+SET status = 'running', started_at = @started_at, error", text[a:b]).group(1)


JS = r'''
const D=require('node:module').createRequire('/app/server/dist/index.mjs')('better-sqlite3'),A=require('assert');const DB=new D(':memory:');
DB.exec("create table queue_jobs(id text primary key,status text,available_at text,queued_at text,created_at text,updated_at text,started_at text,error text)");
for(let i=0;i<10;i++)DB.prepare("insert into queue_jobs values(?,'running',null,'1','1',null,null,null)").run('r'+i);
for(let i=0;i<145;i++)DB.prepare("insert into queue_jobs values(?,'queued',null,?,?,null,null,null)").run('q'+String(i).padStart(3,'0'),'2'+String(i).padStart(3,'0'),'2');
let LIM=11,ON=true,prep=0;const __vfCustom={modEnabled:()=>ON,maxActiveVideos:()=>LIM};
'''


def run(text, expect):
    fn, walk, name, lister, starter, db = dispatcher(text); assert name == starter
    names = set(re.findall(r'(?<![\w$.])([\w$]+)\(', fn)) - {'if', 'catch', 'return', 'function', name, 'String', 'for', 'while', 'switch'}
    aw = re.findall(r'await ([\w$]+)\(', fn); prepare = [n for n in aw if n != 'Promise'][0]
    env = ''.join(f'globalThis[{n!r}]=(...a)=>undefined;' for n in names if n not in (prepare, 'n', 'r'))
    now = re.search(r'let o=([\w$]+)\(\);if\(', fn).group(1); one = re.search(r'let a=([\w$]+)\(e\.id\)', fn).group(1); paused = re.search(r'!t&&([\w$]+)\(\)\.paused', fn).group(1); show = re.search(r'let s=([\w$]+)\(a\)', fn).group(1)
    launch = re.search(r'return ([\w$]+)\(a\.id,\(\)=>n\(a\)\)', fn).group(1); errs = re.findall(r'instanceof ([\w$]+)', fn)
    imp = re.search(r'await Promise\.resolve\(\)\.then\(\(\)=>\(([\w$]+)\(\),([\w$]+)\)\)', fn)
    env += f"globalThis[{db!r}]=DB;globalThis[{now!r}]=()=>'9';globalThis[{one!r}]=i=>DB.prepare('select * from queue_jobs where id=?').get(i);globalThis[{paused!r}]=()=>({{paused:false}});globalThis[{show!r}]=a=>a.id;globalThis[{launch!r}]=async()=>{{}};globalThis[{prepare!r}]=async()=>{{prep++}};globalThis[{imp.group(2)!r}]={{isPipelineRunLive:()=>false,startJobPipeline:()=>{{}}}};"
    env += ''.join(f'globalThis[{e!r}]=class extends Error{{}};' for e in set(errs))
    env += f"globalThis[{lister!r}]=()=>DB.prepare(\"select * from queue_jobs where status='queued' order by queued_at\").all();"
    js = JS + env + fn + f";const go=async()=>{{prep=0;{walk}}};(async()=>{{const a=await go(),p1=prep,b=await go(),p2=prep;LIM=13;await go();const p3=prep,run=DB.prepare(\"select count(*) n from queue_jobs where status='running'\").get().n;ON=false;console.log(JSON.stringify([a,p1,b,p2,p3,run]))}})().catch(e=>{{console.error(e);process.exit(1)}})"
    with tempfile.NamedTemporaryFile('w', suffix='.cjs', delete=False, encoding='utf-8') as f: f.write(js)
    r = subprocess.run(['node', f.name], capture_output=True, text=True, timeout=60); Path(f.name).unlink(); assert r.returncode == 0, r.stderr[-1500:]
    print(expect, r.stdout.strip()); return __import__('json').loads(r.stdout)


old = run(bundle, 'alt [gestartet, geprueft, 2. Lauf, geprueft, Limit 13 geprueft, laufend]:') if M['MARKER'] not in bundle else None; new = run(out, 'neu:')
if old: assert old == ['q000', 290, None, 288, 288, 13], old
assert new == ['q000', 4, None, 2, 6, 13], new
print('ok')
