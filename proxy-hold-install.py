"""ClipVault hold when too few healthy proxies are left (node/proxy-hold.cjs, owner 2026-12-13).

Wraps the scheduler's per-lane dispatcher. Every function is found by a fingerprint; a missing or ambiguous one stops the build.
"""
import re

MARKER = '/* vf-custom:proxy-hold-v1 */'


def _one(pattern, text, what):
    found = set(re.findall(pattern, text))
    if len(found) != 1:
        raise RuntimeError('%s missing or ambiguous (%d)' % (what, len(found)))
    return found.pop()


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('proxy hold hook duplicated')
        return text
    dispatch, lane, purge = _one(r'async function ([\w$]+)\([\w$]+\)\{let [\w$]+=([\w$]+)\([\w$]+\);if\(([\w$]+)\([\w$]+\),[\w$]+\.waiters\.length===0\)\{[\w$]+\.memoryBlocked=!1,', text, 'lane dispatcher')
    kick = _one(r'async function ([\w$]+)\([\w$]+\)\{if\([\w$]+\.get\([\w$]+\)\)\{[\w$]+\.set\([\w$]+,!0\);return\}[\w$]+\.set\([\w$]+,!0\);try\{await ' + re.escape(dispatch) + r'\(', text, 'lane runner')
    return text + (
        f'\n{MARKER};(()=>{{try{{globalThis.__vfProxyHold=require("./vf-custom/proxy-hold.cjs").install({{'
        f'getDispatch:()=>{dispatch},setDispatch:f=>{{{dispatch}=f}},purge:l=>{purge}({lane}(l)),kick:l=>{kick}(l),'
        'log:m=>console.warn("[proxy-hold] "+m)});__vfCustom.report("proxyHold",true)}'
        'catch(e){__vfCustom.report("proxyHold",false,String(e))}})();\n')


if __name__ == '__main__':
    import sys
    from pathlib import Path
    target = Path(sys.argv[1] if len(sys.argv) > 1 else '/app/server/dist/index.mjs')
    source = target.read_text(encoding='utf-8')
    patched = patch_node(source)
    if patched != source:
        target.write_text(patched, encoding='utf-8', newline='')
        print('patched', target)
    else:
        print('already patched', target)
