"""Key-region scan speed-up (2026-12-02, owner: back to yesterday's segment numbers overnight).

The bundle's enclosed-key-region scan (minified MVn in 2026.11.27) runs on the API main thread after every Replicate
background removal, 3x per transparent asset, 0.1-2.3 s each: 38 % of the main thread at 21:02Z. This installer
rebinds it to __vfCustom.wrapKeyRegions (node/key-regions-fast.cjs: bit-identical results, ~3.4x faster, duplicate
call skipped). It goes right behind the drain-throttle hook (drain-throttle-install.py must be in place first).
Fingerprint: the scan's body with its helper names normalized must hash to SCAN_SHA, the region filler (CKa) to
FILL_SHA, and the distance helper must be Math.hypot. The constants are passed as a getter (lazy module init) and
checked against the expected values at the first call; on any mismatch every call goes to the original.
"""
import hashlib
import re

MARKER = '/* vf-custom:key-regions-fast-v1 */'
AFTER = 'catch(e){__vfCustom.report("drainThrottle",false,String(e))}'
ID = r'[\w$]+'
SCAN_HEAD = r'function (' + ID + r')\(\{data:e,width:t,height:r,channels:n,key:o,includeMask:i=!1\}\)\{let a=Math\.max\(1,t\*r\)'
# Names normalized; from the 2026.11.27 bundle (python3 key-regions-install.py <bundle> prints them).
SCAN_SHA = '736189e681a83f78'
FILL_SHA = 'cfbbf3bfc7227366'


def _func_text(text, start):
    # from 'function' at start to its closing brace (parameter list may hold destructuring braces)
    k = text.index('(', start)
    depth = 0
    while True:
        c = text[k]
        if c == '(':
            depth += 1
        elif c == ')':
            depth -= 1
            if depth == 0:
                break
        k += 1
    b = text.index('{', k)
    depth = 0
    e = b
    while True:
        c = text[e]
        if c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0:
                return text[start:e + 1]
        e += 1


def _norm_sha(src, names):
    for i, n in enumerate(sorted(names, key=len, reverse=True)):
        src = re.sub(r'(?<![\w$.])' + re.escape(n) + r'(?![\w$])', f'__N{i}__', src)
    return hashlib.sha256(src.encode()).hexdigest()[:16]


def names(text):
    heads = [m for m in re.finditer(SCAN_HEAD, text)]
    if len(heads) != 1:
        raise RuntimeError(f'key regions fingerprint missing or ambiguous ({len(heads)}): scan head')
    scan = heads[0].group(1)
    body = _func_text(text, heads[0].start())
    m = re.search(r'C\+=(' + ID + r')\(\{candidate:l,data:e,channels:n,', body)
    fill = m and m.group(1)
    m = re.search(r'if\(e\[k\+3\]>=(' + ID + r')\)\{let I=T%t', body)
    lae = m and m.group(1)
    m = re.search(r'if\(e\[k\+3\]>=(' + ID + r')\)\{let I=e\[k\],R=e\[k\+1\],N=e\[k\+2\],\$=(' + ID + r')\(I,R,N,o\)', body)
    xw, dist = (m.group(1), m.group(2)) if m else (None, None)
    m = re.search(r'\(\$<=(' + ID + r')\|\|\$<=(' + ID + r')&&D>=(' + ID + r')&&F<=(' + ID + r')\)&&\(l\[T\]=1\)', body)
    rvn, ska, kka, tka = m.groups() if m else (None,) * 4
    got = dict(scan=scan, fill=fill, lae=lae, xW=xw, dist=dist, RVn=rvn, SKa=ska, kKa=kka, TKa=tka)
    if not all(got.values()):
        raise RuntimeError(f'key regions fingerprint mismatch: names {got}')
    dm = re.findall(r'function ' + re.escape(dist) + r'\(e,t,r,n\)\{return Math\.hypot\(e-n\[0\],t-n\[1\],r-n\[2\]\)\}', text)
    if len(dm) != 1:
        raise RuntimeError('key regions fingerprint mismatch: distance helper is not Math.hypot')
    fill_starts = [m.start() for m in re.finditer(r'function ' + re.escape(fill) + r'\(\{candidate:e,data:t,', text)]
    if len(fill_starts) != 1:
        raise RuntimeError('key regions fingerprint missing: region filler')
    fill_body = _func_text(text, fill_starts[0])
    norm = [scan, fill, lae, xw, dist, rvn, ska, kka, tka]
    got['scanSha'] = _norm_sha(body, norm)
    got['fillSha'] = _norm_sha(fill_body, norm)
    return got


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('key regions hook duplicated')
        return text
    n = names(text)
    if n['scanSha'] != SCAN_SHA or n['fillSha'] != FILL_SHA:
        raise RuntimeError(f'key regions fingerprint changed: scan {n["scanSha"]} (want {SCAN_SHA}), fill {n["fillSha"]} (want {FILL_SHA})')
    if text.count(AFTER) != 1:
        raise RuntimeError('key regions needs the drain-throttle hook (drain-throttle-install.py) exactly once')
    consts = ','.join(f'{k}:{n[k]}' for k in ('lae', 'xW', 'RVn', 'SKa', 'kKa', 'TKa'))
    hook = (f';{MARKER}try{{{n["scan"]}=__vfCustom.wrapKeyRegions({n["scan"]},{{CKa:{n["fill"]},consts:()=>({{{consts}}})}});'
            '__vfCustom.report("keyRegionsFast",true)}'
            'catch(e){__vfCustom.report("keyRegionsFast",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
