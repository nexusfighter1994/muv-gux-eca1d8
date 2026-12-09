"""Allocation-free data check for LLM streams (2026-11-30).

2026-11-30: the API main thread spent about a quarter of its time in garbage collection (a full collection
every 7 s, event loop two seconds behind on average; 15:04:50Z main loop blocked for 89.6 s, docker unhealthy).
An allocation sample showed 157 MB of new memory per second, 44 % of it from the small check the stream reader
runs on every chunk of every LLM answer ("does this chunk carry data: content?"): it walks the chunk with a
string iterator and builds the field name by string concatenation. node/sse-data-detector.cjs is the same state
machine on character codes without creating strings; its tests compare it with the app's function.

This installer rebinds the app's factory for that check. The fingerprint is the app function character for
character: if the vendor changes it in any way, the build stops instead of installing a check that might differ.
It goes right behind the pause-map-release hook (pause-map-release-install.py must be in place first).
"""
import re

MARKER = '/* vf-custom:sse-data-detector-v1 */'
AFTER = 'catch(e){__vfCustom.report("pauseMapRelease",false,String(e))}'
ID = r'[\w$]+'
# The app's function, exactly (the line break inside the back quotes is a real line break in the bundle).
SHAPE = (r'function (' + ID + r')\(\)\{let e="",t="field";return r=>\{let n=!1;for\(let o of String\(r\|\|""\)\)\{if\(o===`\n`\|\|o==="\\r"\)'
         r'\{e="",t="field";continue\}if\(t==="data"\)\{/\\s/u\.test\(o\)\|\|\(n=!0\);continue\}'
         r't!=="other"&&\(e\+=o,"data:"\.startsWith\(e\)\?e==="data:"&&\(t="data"\):t="other"\)\}return n\}\}')


def names(text):
    found = re.findall(SHAPE, text)
    if len(found) != 1:
        raise RuntimeError(f'sse data detector fingerprint missing or ambiguous ({len(found)}): the app function changed')
    factory = found[0]
    uses = len(re.findall(r'(?<![\w$.])' + re.escape(factory) + r'\(', text))
    if uses != 2:
        raise RuntimeError(f'sse data detector fingerprint mismatch: factory is used {uses - 1} times, expected once')
    if len(re.findall(r'=' + re.escape(factory) + r'\(\),', text)) != 1:
        raise RuntimeError('sse data detector fingerprint mismatch: the stream reader does not create it the known way')
    return {'factory': factory}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('sse data detector hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('sse data detector needs the pause-map-release hook (pause-map-release-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["factory"]}=__vfCustom.wrapSseDataDetector({n["factory"]});__vfCustom.report("sseDataDetector",true)}}'
            'catch(e){__vfCustom.report("sseDataDetector",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
