"""Key-region scan speed-up (2026-12-02, owner: back to yesterday's segment numbers overnight).

The bundle's enclosed-key-region scan (minified MVn in 2026.11.27, Bio in 2026.12.08) runs on the API main thread after
every Replicate background removal, 3x per transparent asset, 0.1-2.3 s each: 38 % of the main thread at 21:02Z. This
installer rebinds it to __vfCustom.wrapKeyRegions (node/key-regions-fast.cjs: bit-identical results, ~3.4x faster,
duplicate call skipped). It goes right behind the drain-throttle hook (drain-throttle-install.py must be in place first).
Fingerprint: the scan's body and the region filler, each with all minified names normalised (update-tools/jsnorm.py),
must hash to SCAN_SHA / FILL_SHA, and the distance helper must be Math.hypot. The constants are passed as a getter (lazy
module init) and checked against the expected values at the first call; on any mismatch every call goes to the original.

2026-12-09: the fingerprint no longer depends on the minifier's local variable names (2026.12.08.13 renamed them while
the code stayed the same); both releases give the same hashes.
"""
import re
import runpy
from pathlib import Path

MARKER = '/* vf-custom:key-regions-fast-v1 */'
AFTER = 'catch(e){__vfCustom.report("drainThrottle",false,String(e))}'
ID = r'[\w$]+'
SCAN_HEAD = r'function (' + ID + r')\(\{data:e,width:t,height:r,channels:n,key:o,includeMask:i=!1\}\)\{let a=Math\.max\(1,t\*r\)'
# sha256[:16] of the normalised function text; identical for the 2026.11.27.14 and 2026.12.08.13 bundles
# (python3 key-regions-install.py <bundle> prints them).
SCAN_SHA = 'ddc9ac9eebd8f13b'
FILL_SHA = 'a188b2ec9d6cc9e7'

_JSNORM = runpy.run_path(str(Path(__file__).with_name('update-tools') / 'jsnorm.py'))


def names(text):
    heads = [m for m in re.finditer(SCAN_HEAD, text)]
    if len(heads) != 1:
        raise RuntimeError(f'key regions fingerprint missing or ambiguous ({len(heads)}): scan head')
    scan = heads[0].group(1)
    body = _JSNORM['function_text'](text, heads[0].start())
    # e (data), t (width), n (channels), o (key) are parameter names pinned by SCAN_HEAD; every other name is free.
    m = re.search(ID + r'\+=(' + ID + r')\(\{candidate:' + ID + r',data:e,channels:n,', body)
    fill = m and m.group(1)
    m = re.search(r'if\(e\[(' + ID + r')\+3\]>=(' + ID + r')\)\{let ' + ID + r'=' + ID + r'%t', body)
    lae = m and m.group(2)
    m = re.search(r'if\(e\[(' + ID + r')\+3\]>=(' + ID + r')\)\{let (' + ID + r')=e\[\1\],(' + ID + r')=e\[\1\+1\],(' + ID
                  + r')=e\[\1\+2\],(' + ID + r')=(' + ID + r')\(\3,\4,\5,o\)', body)
    xw, dist, d = (m.group(2), m.group(7), m.group(6)) if m else (None, None, None)
    rvn = ska = kka = tka = None
    if d:
        m = re.search(r'\(' + re.escape(d) + r'<=(' + ID + r')\|\|' + re.escape(d) + r'<=(' + ID + r')&&' + ID + r'>=(' + ID
                      + r')&&' + ID + r'<=(' + ID + r')\)&&\(' + ID + r'\[' + ID + r'\]=1\)', body)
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
    fill_body = _JSNORM['function_text'](text, fill_starts[0])
    got['scanSha'] = _JSNORM['normalised_sha'](body)
    got['fillSha'] = _JSNORM['normalised_sha'](fill_body)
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
