"""Thumbnail safety net (2026-12-20): a video never finishes without thumbnails.

Owner: "Schau das bei vidforge nie die thumbnails vergessen werden die muessen irgendwie immer generiert werden" and
"Auch ohne referenz wenn das spinnt muss er es schaffen ein thumbnail zu generieren finde nen weg!".
Logic in node/thumbnail-always.cjs. This installer appends one tail hook that
wraps the thumbnail set generator (thumbnails step + "regenerate thumbnails") OUTSIDE the thumbnail directions wrapper:
when the run with the reference throws or makes nothing, the set is made again without the reference (title + script).
Hot knob: /data/runtime/vf-thumbnail-always.json {enabled, noRefRetries, waitSec}.
Second hook (owner 20.12.: "Mit weniger als 3 keinen neuen satz sondern nur das fehlende nachgenerieren"): installs
globalThis.__vfThumbTopUp {start(id), status(id), stats} built from the helpers of the app's own "regenerate thumbnails"
function; the host cron vf-thumb-autofix.py calls it to add only the missing thumbnails of a finished video.
"""
import re
import runpy
from pathlib import Path

MARKER = '/* vf-custom:thumbnail-always-v1 */'
TOPUP_MARKER = '/* vf-custom:thumbnail-topup-v1 */'
DIRECTIONS_MARKER = '/* vf-custom:thumbnail-directions-v1 */'
HERE = Path(__file__).resolve().parent


def names(text):
    # Same set generator fingerprint as the directions hook (one source of truth).
    return runpy.run_path(str(HERE / 'thumbnail-directions-install.py'))['names'](text)


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'thumbnail top-up fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def topup_names(text):
    """Helper names taken from the app's own regenerate function (2026.12.08 bundle: Akr)."""
    pat = r'async function [\w$]+\(e,\{deps:t=\{\}\}=\{\}\)\{let\{job:r,pipeline:n\}='
    heads = list(re.finditer(pat, text))
    if len(heads) != 1:
        raise RuntimeError(f'thumbnail top-up: regenerate function not found or ambiguous ({len(heads)})')
    head = heads[0]
    body = text[head.start():head.start() + 4000]
    return {
        'loadJob': _one(r'let\{job:r,pipeline:n\}=([\w$]+)\(e\)', body, 'loadJob'),
        'prior': _one(r'let o=([\w$]+)\(n\),i=o\.intake', body, 'prior'),
        'emit': _one(r'l=y=>([\w$]+)\(\{jobId:e,\.\.\.y\}\)', body, 'emit'),
        'ref': _one(r'\{url:u,derivedFromReferenceVideo:d\}=([\w$]+)\(s\)', body, 'ref'),
        'crypto': _one(r'f=`set-\$\{([\w$]+)\.randomUUID\(\)\}`', body, 'uuid'),
        'setDir': _one(r',h=([\w$]+)\(c,f\),m=\{', body, 'setDir'),
        'snapshot': _one(r'generationSnapshot:([\w$]+)\(r\.generation_snapshot_json\?\?null\)', body, 'snapshot'),
        'db': _one(r'checkAbort:\(\)=>\{\},db:([\w$]+),nowIso:[\w$]+,deps:t\}', body, 'db'),
        'nowIso': _one(r'checkAbort:\(\)=>\{\},db:[\w$]+,nowIso:([\w$]+),deps:t\}', body, 'nowIso'),
        'generator': _one(r'g=await ([\w$]+)\(\{ctx:m,intake:s,slug:c', body, 'generator'),
    }


def topup_hook(t):
    return (f'{TOPUP_MARKER};(()=>{{try{{globalThis.__vfThumbTopUp=__vfCustom.createThumbTopUp({{'
            f'loadJob:e=>{t["loadJob"]}(e),prior:e=>{t["prior"]}(e),emit:e=>{t["emit"]}(e),parseSnapshot:e=>{t["snapshot"]}(e),'
            f'setDir:(a,b)=>{t["setDir"]}(a,b),db:()=>{t["db"]},nowIso:()=>{t["nowIso"]}(),ref:e=>{t["ref"]}(e),'
            f'uuid:()=>{t["crypto"]}.randomUUID(),generator:a=>{t["generator"]}(a)}});'
            '__vfCustom.report("thumbnailTopUp",true)}catch(e){__vfCustom.report("thumbnailTopUp",false,String(e))}})();')


def hook(n):
    return (f'{MARKER};(()=>{{try{{{n["generator"]}=__vfCustom.wrapThumbnailAlways({n["generator"]});'
            '__vfCustom.report("thumbnailAlways",true)}catch(e){__vfCustom.report("thumbnailAlways",false,String(e))}})();')


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('thumbnail always hook duplicated')
    else:
        if DIRECTIONS_MARKER not in text:
            raise RuntimeError('thumbnail always: install the thumbnail directions hook first (it must stay the inner wrapper)')
        text = text + '\n' + hook(names(text)) + '\n'
    if TOPUP_MARKER in text:
        if text.count(TOPUP_MARKER) != 1:
            raise RuntimeError('thumbnail top-up hook duplicated')
        return text
    return text + topup_hook(topup_names(text)) + '\n'


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src)['generator'], topup_names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2])
