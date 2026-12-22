"""Leaderboard statistics off the API thread (2026-12-20, owner: "Dann beobachte wieso sie so brutal lange hing und
fixe das dann!").

Once a day the stock leaderboard statistics (tsi in dist/index.mjs, called by the daily-cached VBe) run nine
synchronous better-sqlite3 queries over usage_records / analytics_jobs on the API main thread: 161.8 s standstill on
20.12.2026 19:50:16-19:52:58Z (170-191 s on 16./17.12.). Logic in node/leaderboard-offload.cjs (tests
tests/leaderboard-offload.test.cjs): the same SQL runs ~40 min before the next daily run in a child process with a
read-only connection; the DB handle's prepare() serves those exact statements from the child's rows when they are
fresh (<= 90 min) and the parameter is the same, everything else goes to the stock prepare.

This installer appends one module-scope block that polls every 2 s (max 60 min) until the DB handle, tsi, the SQL
filter constant and the joinedAt reader exist, then installs. Off at start: /data/runtime/vf-leaderboard-offload.json
{"enabled": false}; at runtime globalThis.__vfLeaderboardOffload.enabled = false. State __vfLeaderboardOffload, boot
status __vfLeaderboardOffloadBoot. Names are found by fingerprint; a missing or ambiguous one stops the build.
"""
import re

MARKER = '/* vf-custom:leaderboard-offload-v1 */'

FINGERPRINTS = {
    'tsi': r'function ([\w$]+)\(\{timeZone:e="UTC",now:t=Date\.now\(\),competition:r=null,joined:n=!1,since:o=null\}=\{\}\)\{',
    'esi': r'(?<![\w$.])([\w$]+)="\(u\.meta_json IS NULL OR json_extract\(u\.meta_json, \'\$\.mock\'\) IS NOT 1\)"',
    'aOc': r'function ([\w$]+)\(\)\{let e=[\w$]+\(\);return e\.joined&&e\.joinedAt\?e\.joinedAt:null\}',
    'db': r'function [\w$]+\(e,\.\.\.t\)\{try\{return ([\w$]+)\.prepare\(e\)\.get\(\.\.\.t\)\}catch\{return null\}\}',
}

BLOCK = r'''
/* vf-custom:leaderboard-offload-v1 */;(()=>{const G=globalThis;
const knob=n=>{try{return JSON.parse(process.getBuiltinModule("node:fs").readFileSync("/data/runtime/vf-"+n+".json","utf8"))||{}}catch(e){return{}}};
const boot=G.__vfLeaderboardOffloadBoot={version:"leaderboard-offload-v1",startedAt:new Date().toISOString(),status:"waiting",polls:0};
const go=()=>{
 if(G.__vfLeaderboardOffload)return"done:already installed";
 if(knob("leaderboard-offload").enabled===!1)return"done:off by /data/runtime/vf-leaderboard-offload.json";
 let db,fn,filter,since;try{db=__DB__;fn=__TSI__;filter=__ESI__;since=__AOC__}catch(e){return"wait"}
 if(!db||typeof db.prepare!=="function"||typeof db.name!=="string"||typeof fn!=="function"||typeof filter!=="string"||typeof since!=="function")return"wait";
 const require=process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
 const M=require("/app/server/dist/vf-custom/leaderboard-offload.cjs");
 const statements=M.extractStatements(String(fn),filter);
 const state=M.createState({startDelayMs:15*6e4});
 const un=M.wrapPrepare(db,statements,state);
 M.startScheduler(state,{spawn:require("node:child_process").spawn,execPath:process.execPath,os:require("node:os")},
  {getParam:()=>since(),getFloorMs:()=>G.__vfLeaderboardDaily&&G.__vfLeaderboardDaily.floorMs,statements,
   child:{dbPath:db.name,sqlitePath:require.resolve("better-sqlite3"),childPath:"/app/server/dist/vf-custom/leaderboard-offload-child.cjs",timeoutMs:state.childTimeoutMs,nice:15}});
 state.uninstall=()=>{state.stop();return un()};state.boot="boot "+new Date().toISOString();
 G.__vfLeaderboardOffload=state;
 return"done:installed "+M.VERSION+" ("+statements.length+" statements)"};
const deadline=Date.now()+36e5;
const tick=()=>{boot.polls+=1;let r;try{r=go()}catch(e){r="done:ERR "+String(e&&e.message||e).slice(0,200)}
 if(r==="wait"){if(Date.now()<deadline){const t=setTimeout(tick,2e3);t.unref?.()}else{boot.status="ERR gave up after 60 min"}return}
 boot.status=r.slice(5);
 try{__vfCustom.report("leaderboardOffload",r.startsWith("done:installed")||r.startsWith("done:already")||r.startsWith("done:off"),r)}catch(e){}};
const t0=setTimeout(tick,0);t0.unref?.()})();
'''


def names(text):
    out = {}
    for key, rx in FINGERPRINTS.items():
        found = re.findall(rx, text)
        if len(found) != 1:
            raise RuntimeError(f'leaderboard offload: {key} fingerprint missing or ambiguous ({len(found)})')
        out[key] = found[0]
    # the statistics function must read through that DB handle
    head = text.find('function ' + out['tsi'] + '({timeZone:e="UTC"')
    body = text[head:head + 6000]
    if body.count(out['db'] + '.prepare(') < 6 or out['esi'] not in body:
        raise RuntimeError('leaderboard offload: statistics function does not use the expected DB handle / filter')
    return out


def patch_node(text):
    if MARKER in text:
        return text
    n = names(text)
    block = BLOCK.replace('__DB__', n['db']).replace('__TSI__', n['tsi']).replace('__ESI__', n['esi']).replace('__AOC__', n['aOc'])
    return text.rstrip('\n') + '\n' + block.lstrip('\n')


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
