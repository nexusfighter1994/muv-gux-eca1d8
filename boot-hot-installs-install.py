"""Boot-time install of the two changes that so far ran hot only (wired 2026-12-03, owner: "Alle unsere änderungen
müssen ins build script"). Until now both had to be re-installed by hand after every API start (rp/hot-run.sh).

1. frame-batch (30.11.): vision frames (Lx) and contact sheets (mKe, after the sheet gate of custom.mjs) decode each
   clip once (node/frame-batch.cjs, tests tests/frame-batch.test.cjs). Off: /data/runtime/vf-frame-batch.json
   {"enabled": false} at start, or globalThis.__vfFrameBatch.enabled.vision / .sheet = false while running.
2. leaderboard-daily (30.11.): the leaderboard statistics (K$e -> six sync scans of usage_records, 82-96 s API
   standstill) are recomputed at most once per 24 h instead of every 3 h; {fresh: true} still recomputes. Off:
   /data/runtime/vf-leaderboard-daily.json {"enabled": false} at start, or globalThis.__vfLeaderboardDaily.enabled = false.

The appended block is the tested hot code (claude-watch/rp/hot-frame-batch.js, hot-leaderboard-daily.js) with the same
guards. It runs at module scope, polls every 2 s until the lazily initialized values exist and the sheet gate has bound
mKe, then binds; a guard that fails leaves the stock path. Gives up after 60 min. State: globalThis.__vfBootHotInstalls.
The block is written with the names of the 2026.11.27.14 bundle and renamed to the current bundle's names at install
time (NAMES below). leaderboard-cache-install.py must run first: the leaderboard function carries its
leaderboard-dirty-floor-v1 marker. Missing names stop the build here.
"""
import re

MARKER = '/* vf-custom:boot-hot-installs-v1 */'

# The names in NEEDED (<name>) and in BLOCK are those of the 2026.11.27.14 bundle (the test in
# tests/boot-hot-installs.test.mjs runs BLOCK with these stand-ins). NAMES maps them to the current bundle
# (2026.12.08.13; found with update-tools/jsnorm.py, every function identical after renaming).
NAMES = {'Lx': 'Kf', 'mKe': 'int', 'Je': 'Ye', 'GQt': 'R7t', 'WQt': 'N7t', 'xZ': 'Q9', 'I2': 'eC', 'R2': 'tC',
         'hKe': 'ont', 'J6n': 'h7n', 'K$e': 'VBe', 'Mht': 'yvt'}
# A name may follow a spread ([...xZ]) but never a property dot (a.xZ).
_NAME_RX = re.compile(r'(?:(?<=\.\.\.)|(?<![\w$.]))(?:' + '|'.join(re.escape(n) for n in sorted(NAMES, key=len, reverse=True)) + r')(?![\w$])')
_LEFTOVER_RX = re.compile(r'(?<![\w$])(?:' + '|'.join(re.escape(n) for n in sorted(NAMES, key=len, reverse=True)) + r')(?![\w$])')

NEEDED = {
    'Lx': r'function <Lx>\(e,t,\{maxEdge:r=640\}=\{\}\)\{',
    'mKe': r'function <mKe>\(e,t,r=\{\}\)\{',
    'Je': r'function <Je>\(e,t=\{\}\)\{',
    'GQt': r'function <GQt>\(e\)\{return`scale=min\(',
    'WQt': r'function <WQt>\(e\)\{',
    'xZ': r'(?<![\w$.])<xZ>=Object\.freeze\(\["-pix_fmt","yuvj420p","-strict","unofficial"\]\)',
    'I2/R2': r'(?<![\w$.])<I2>=640,<R2>=360,',
    'hKe': r'(?<![\w$.])<hKe>="FRAME_EXTRACT_EMPTY"',
    'J6n': r'(?<![\w$.])<J6n>=\["0_0","640_0"',
    'K$e': r'function <K$e>\(\{fresh:e=!1\}=\{\}\)\{/\* vf-custom:leaderboard-dirty-floor-v1 \*/',
    'Mht': r'(?<![\w$.])<Mht>=null,',
    'sheetGate': r'installSheetBatch\(\{getSheet:\(\)=><mKe>,setSheet:v=>\{<mKe>=v\}',
}


def _needed(rx):
    return re.sub(r'<([\w$]+)>', lambda m: re.escape(NAMES[m.group(1)]), rx)


def current_block():
    """BLOCK with the template names replaced by the current bundle's names."""
    out = _NAME_RX.sub(lambda m: NAMES[m.group(0)], BLOCK)
    # 2026-12-09: the first version of this rename skipped names behind a spread and left [...xZ] in the block.
    left = sorted(set(m.group(0) for m in _LEFTOVER_RX.finditer(out)) - set(NAMES.values()))
    if left:
        raise RuntimeError('boot hot installs: template names left in the block: ' + ', '.join(left))
    return out


BLOCK = r'''
/* vf-custom:boot-hot-installs-v1 */;(()=>{const G=globalThis;
const knob=n=>{try{return JSON.parse(process.getBuiltinModule("node:fs").readFileSync("/data/runtime/vf-"+n+".json","utf8"))||{}}catch(e){return{}}};
const state=G.__vfBootHotInstalls={version:"boot-hot-installs-v1",startedAt:new Date().toISOString(),frameBatch:"waiting",leaderboardDaily:"waiting",polls:0};
const fb=()=>{
 if(G.__vfFrameBatch)return"done:already installed";
 if(knob("frame-batch").enabled===!1)return"done:off by /data/runtime/vf-frame-batch.json";
 if(typeof Lx!=="function"||typeof mKe!=="function"||typeof Je!=="function"||typeof GQt!=="function"||typeof WQt!=="function"
  ||!Array.isArray(xZ)||typeof I2!=="number"||typeof R2!=="number"||typeof J6n!=="string"||typeof hKe!=="string")return"wait";
 const lx=String(Lx),mk=String(mKe);
 if(!mk.includes("extractFrame"))return"wait";
 if(!lx.includes(".frame-${o}-${u}.jpg")||!lx.includes("maxEdge:r=640"))return"done:ERR Lx is not the function this was written for";
 if(GQt(640)!==["scale=min(640",",iw):min(640",",ih):force_original_aspect_ratio=decrease"].join(String.fromCharCode(92))||xZ.join(" ")!=="-pix_fmt yuvj420p -strict unofficial"
  ||I2!==640||R2!==360||WQt(9).length!==9)return"done:ERR helper values differ from the tested ones";
 const require=process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
 const mod=require("/app/server/dist/vf-custom/frame-batch.cjs");
 const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),crypto=require("node:crypto");
 const st=mod.createState();const run=a=>Je(a);const stockVision=Lx,previousSheet=mKe;
 const vision=mod.wrapVision(stockVision,{run,scaleFilter:e=>GQt(e),tail:[...xZ],fs,uuid:()=>crypto.randomUUID(),missingCode:hKe,state:st});
 const gate=mod.createGate(16);
 const sheet=mod.wrapSheet(previousSheet,{run,times:t=>WQt(t),cellWidth:()=>I2,cellHeight:()=>R2,layout:()=>J6n,tail:[...xZ],fs,os,path,uuid:()=>crypto.randomUUID(),gate,state:st});
 Lx=vision;mKe=sheet;st.boot=new Date().toISOString();st.gate={active:gate.active,queued:gate.queued,stats:gate.stats};G.__vfFrameBatch=st;
 return"done:installed "+mod.VERSION+" (bound "+(Lx===vision)+"/"+(mKe===sheet)+")"};
const lb=()=>{
 if(G.__vfLeaderboardDaily)return"done:already installed";
 if(knob("leaderboard-daily").enabled===!1)return"done:off by /data/runtime/vf-leaderboard-daily.json";
 if(typeof K$e!=="function")return"wait";
 const src=String(K$e);
 if(!src.includes("leaderboard-dirty-floor-v1")||!src.includes("Mht.value")||!src.includes("fresh:e=!1"))return"done:ERR K$e is not the function this was written for";
 const stock=K$e;
 const s={version:"leaderboard-daily-v1",enabled:!0,floorMs:864e5,served:0,passed:0,errors:0,lastError:null,installedAt:new Date().toISOString(),lastPassedAt:null};
 const wrapped=async function(options){try{if(s.enabled&&!(options&&options.fresh)&&Mht&&Mht.value&&Number.isFinite(Mht.at)&&Date.now()-Mht.at<s.floorMs){s.served+=1;return Mht.value}}
  catch(error){s.errors+=1;s.lastError=String(error&&error.message||error).slice(0,200)}
  s.passed+=1;s.lastPassedAt=new Date().toISOString();return stock.apply(this,arguments)};
 K$e=wrapped;s.cacheAgeS=()=>{try{return Mht?Math.round((Date.now()-Mht.at)/1e3):null}catch(e){return null}};G.__vfLeaderboardDaily=s;
 return"done:installed "+s.version+" (bound "+(K$e===wrapped)+")"};
const report=(k,v)=>{try{__vfCustom.report(k,v.startsWith("done:installed")||v.startsWith("done:already")||v.startsWith("done:off"),v)}catch(e){}};
const step=(k,f)=>{if(!String(state[k]).startsWith("waiting"))return;let r;try{r=f()}catch(e){r="wait"}
 if(r!=="wait"){state[k]=r.slice(5);report(k,r)}};
const deadline=Date.now()+36e5;
const tick=()=>{state.polls+=1;step("frameBatch",fb);step("leaderboardDaily",lb);
 if(String(state.frameBatch).startsWith("waiting")||String(state.leaderboardDaily).startsWith("waiting")){
  if(Date.now()<deadline){const t=setTimeout(tick,2e3);t.unref?.()}
  else{for(const k of["frameBatch","leaderboardDaily"])if(String(state[k]).startsWith("waiting")){state[k]="ERR gave up after 60 min";report(k,"done:ERR gave up after 60 min")}}}};
const t0=setTimeout(tick,0);t0.unref?.()})();
'''


def patch_node(text):
    if MARKER in text:
        return text
    for name, rx in NEEDED.items():
        n = len(re.findall(_needed(rx), text))
        if n != 1:
            raise RuntimeError(f'boot hot installs: {name} fingerprint missing or ambiguous ({n})')
    return text.rstrip('\n') + '\n' + current_block().lstrip('\n')


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
