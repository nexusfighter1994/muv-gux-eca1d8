"""Image search status polls throttled (2026-12-20, owner: "Ja dann schau mit suche das problem und fixe es!").

Every image search task is polled once per second (Rhs = 1e3) through the search client object (2026.12.08.13 bundle:
Oh, a plain object with an own request()). With a search backlog that was ~450 HTTP requests per second on the API
main thread (loop 95-98 % busy). Logic in node/search-status-throttle.cjs (tests tests/search-status-throttle.test.cjs):
a non-final status answer is reused for 2 s (running) / 5 s (queued) per task; final answers and errors never.

This installer appends one module-scope block that polls every 2 s (max 60 min) until the client exists, then wraps
its request(). Off at start: /data/runtime/vf-search-status-throttle.json {"enabled": false} (also read every 10 s
while running). State globalThis.__vfSearchStatusThrottle, boot status __vfSearchStatusThrottleBoot.
"""
import re

MARKER = '/* vf-custom:search-status-throttle-v1 */'

FINGERPRINTS = {
    # the image search compares its client with the default search client
    'client': r'u\.serphouseActive\?\?\(d===([\w$]+)&&',
    # status poll path and the 1-s interval this was written for
    'poll': r'e\.request\(`/api/tasks/\$\{encodeURIComponent\(p\)\}/status`\)',
    'interval': r'(?<![\w$.])Rhs=1e3[;,]',
}

# the status poll is written twice in one expression (with and without the search lane)
EXPECT = {'poll': 2}

BLOCK = r'''
/* vf-custom:search-status-throttle-v1 */;(()=>{const G=globalThis;
const knob=n=>{try{return JSON.parse(process.getBuiltinModule("node:fs").readFileSync("/data/runtime/vf-"+n+".json","utf8"))||{}}catch(e){return{}}};
const boot=G.__vfSearchStatusThrottleBoot={version:"search-status-throttle-v1",startedAt:new Date().toISOString(),status:"waiting",polls:0};
const go=()=>{
 if(G.__vfSearchStatusThrottle)return"done:already installed";
 if(knob("search-status-throttle").enabled===!1)return"done:off by /data/runtime/vf-search-status-throttle.json";
 let c;try{c=__CLIENT__}catch(e){return"wait"}
 if(!c||typeof c!=="object"||typeof c.request!=="function")return"wait";
 if(c.name!=="search")return"done:ERR search client name is "+String(c.name).slice(0,40);
 const require=process.getBuiltinModule("node:module").createRequire("/app/server/dist/index.mjs");
 const M=require("/app/server/dist/vf-custom/search-status-throttle.cjs");
 const state=M.createState({});const un=M.wrapRequest(c,state);
 const stopKnob=M.watchKnob(state,{fs:require("node:fs"),file:"/data/runtime/vf-search-status-throttle.json"});
 state.uninstall=()=>{stopKnob();return un()};state.boot="boot "+new Date().toISOString();
 G.__vfSearchStatusThrottle=state;
 return"done:installed "+M.VERSION};
const deadline=Date.now()+36e5;
const tick=()=>{boot.polls+=1;let r;try{r=go()}catch(e){r="done:ERR "+String(e&&e.message||e).slice(0,200)}
 if(r==="wait"){if(Date.now()<deadline){const t=setTimeout(tick,2e3);t.unref?.()}else{boot.status="ERR gave up after 60 min"}return}
 boot.status=r.slice(5);
 try{__vfCustom.report("searchStatusThrottle",r.startsWith("done:installed")||r.startsWith("done:already")||r.startsWith("done:off"),r)}catch(e){}};
const t0=setTimeout(tick,0);t0.unref?.()})();
'''


def names(text):
    out = {}
    for key, rx in FINGERPRINTS.items():
        found = re.findall(rx, text)
        if len(found) != EXPECT.get(key, 1):
            raise RuntimeError(f'search status throttle: {key} fingerprint missing or ambiguous ({len(found)})')
        out[key] = found[0]
    return out


def patch_node(text):
    if MARKER in text:
        return text
    n = names(text)
    return text.rstrip('\n') + '\n' + BLOCK.replace('__CLIENT__', n['client']).lstrip('\n')


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src)['client'])
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
