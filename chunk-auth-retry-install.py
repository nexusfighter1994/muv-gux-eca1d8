"""Render-authorization retry for whole chunks (2026-11-30): a chunk whose segments are done waits and runs its
remaining steps again when the app's own render authorization is temporarily unavailable, instead of being
rejected and failing the video at the end of the chunkRender step.

Owner 2026-11-30: "Schau ob man bei dem lizenz was machen kann ... schau ob du das implimentieren kannst".
That day eight videos failed with "chunkRender step: N chunk(s) failed - Render authorization is temporarily
unavailable" at 193/194, 339/340, 220/221 ...: a chunk had been rejected during a locked window an hour
earlier (the licence layer locks a video out for at least three minutes after one failed request), and the
video only noticed when all its other chunks were done. Logic in node/chunk-auth-retry.cjs. This installer
wraps the one function that works on a chunk; nothing about the authorization itself is touched.
Needs the auth-retry hook (auth-retry-install.py) to be in place first: this hook goes right behind it.
Hot knob: /data/runtime/vf-chunk-auth-retry.json.
"""
import re

MARKER = '/* vf-custom:chunk-auth-retry-v1 */'
AFTER = 'catch(e){__vfCustom.report("authRetry",false,String(e))}'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'chunk auth retry fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    # The chunk render loop calls exactly one worker per chunk ...
    # 2026.12.08 reads the row again per attempt (row:M.get(Q.id)) and wraps the call in its own LLM-circuit wait;
    # 2026.11.27 passed the loop row (row:H).
    worker = _one(r'\(\)=>([\w$]+)\(\{ctx:\{\.\.\.e,checkAbort:[\w$]+\},row:[\w$]+(?:\.get\([\w$]+\.id\))?,slug:', text, 'chunk worker call')
    # ... and that worker is one plain function of the module that reads its database handle from ctx.
    if len(re.findall(r'async function ' + re.escape(worker) + r'\(\{ctx:e,row:t,[^)]*\}\)\{let\{db:', text)) != 1:
        raise RuntimeError('chunk auth retry fingerprint missing or ambiguous: chunk worker definition')
    if len(re.findall(r'(?<![\w$.])' + re.escape(worker) + r'\(', text)) != 2:
        raise RuntimeError('chunk auth retry fingerprint missing or ambiguous: chunk worker is used elsewhere too')
    # The registry of patient waits that the stall watchdog of the chunkRender step counts as progress.
    patient = _one(r'function ([\w$]+)\(e\)\{let t=[\w$]+\.get\(e\)\|\|\{activeCalls:0,lastCycleAt:0\}', text, 'patient wait registry')
    return {'worker': worker, 'patient': patient}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('chunk auth retry hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('chunk auth retry needs the auth-retry hook (auth-retry-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["worker"]}=__vfCustom.wrapChunkAuthRetry({n["worker"]},'
            f'{{patient:e=>{n["patient"]}(e)}});__vfCustom.report("chunkAuthRetry",true)}}'
            'catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
