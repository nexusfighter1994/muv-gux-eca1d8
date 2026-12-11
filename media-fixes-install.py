"""Owner requests 10.12.2026 built into the bundle (node/media-fixes.cjs), see that file for the reasons:
1. Fish Audio TTS waits and retries on transient errors instead of failing the video.
2. Openlux gpt-image-2.5/2.6 joins the native-alpha asset path and sends transparent PNG requests.
3. Primary matte model lucataco/remove-bg (Bria stays the fallback).

Every bundle function is found by a fingerprint; a missing or ambiguous fingerprint stops the build.
"""
import re

MARKER = '/* vf-custom:media-fixes-v1 */'


def _one(pattern, text, what):
    found = set(re.findall(pattern, text))
    if len(found) != 1:
        raise RuntimeError('%s missing or ambiguous (%d)' % (what, len(found)))
    return found.pop()


def _names(text):
    fish = _one(r'let [\w$]+=[\w$]+=>([\w$]+)\([\w$]+\.apiKey,\(\)=>[\w$]+\(`\$\{[\w$]+\}/v1/tts`', text, 'Fish TTS runner')
    qn = _one(r'function ([\w$]+)\([\w$]+\)\{if\(!\["cli-proxy","fal"\]\.includes\([\w$]+\?\.provider\)\)return null;', text, 'native-alpha route rule')
    render = _one(r'async function ([\w$]+)\(\{route:[\w$]+,prompt:[\w$]+,aspectRatio:[\w$]+,referenceImagePaths:[\w$]+=\[\],referenceImageUrls:', text, 'image route renderer')
    start = text.find('async function ' + render + '(')
    body = text[start:start + 6000]
    http = _one(r'let [\w$]+=await ([\w$]+)\(`\$\{[\w$]+\}/images/\$\{', body, 'image HTTP helper')
    primary = _one(r'([\w$]+)="851-labs/background-remover",[\w$]+="bria/remove-background"', text, 'matte model constants')
    client = _one(r'([\w$]+)=\{createPrediction:[\w$]+,waitForPrediction:[\w$]+,runPrediction:[\w$]+,extractOutputUrl:', text, 'Replicate client')
    matte = _one(r'async function ([\w$]+)\(\{replicateImpl:[\w$]+,rawPath:[\w$]+,removedPath:[\w$]+,keyColor:', text, 'matte function')
    logger = _one(r'([\w$]+)\.warn\(\{provider:"replicate",model:[\w$]+,attempt:', text, 'logger')
    return fish, qn, render, http, primary, client, logger, matte


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('media fixes hook duplicated')
        return text
    fish, qn, render, http, primary, client, logger, matte = _names(text)
    req = 'require("./vf-custom/media-fixes.cjs")'
    hook = (
        f'\n{MARKER};'
        f'try{{{fish}={req}.wrapFishTts({fish},{{log:(o,m)=>{logger}.warn(o,m)}});globalThis.__vfFishWait={{stats:{req}.fishStats}};'
        '__vfCustom.report("mediaFixesFish",true)}catch(e){__vfCustom.report("mediaFixesFish",false,String(e))}'
        f'try{{const w={req}.openluxAlpha({{qn:{qn},render:{render},http:{http}}});{qn}=w.qn;{render}=w.render;{http}=w.http;'
        'globalThis.__vfOlAlpha={stats:w.stats};__vfCustom.report("mediaFixesOpenluxAlpha",true)}'
        'catch(e){__vfCustom.report("mediaFixesOpenluxAlpha",false,String(e))}'
        # The matte model constant and the Replicate client are set inside a lazy module initializer, so they may not exist
        # yet when this tail runs: switch them on the first matte call instead (by then both are initialized).
        f'try{{const o={matte};let d=!1;{matte}=async function(...a){{if(!d){{d=!0;try{{const m={req}.mattePrimary({client});if(m){primary}=m;'
        f'globalThis.__vfMattePrimary={{model:{primary},stats:{req}.matteStats}}}}catch(e){{}}}}return o.apply(this,a)}};'
        '__vfCustom.report("mediaFixesMatte",true)}catch(e){__vfCustom.report("mediaFixesMatte",false,String(e))}\n')
    return text + hook


if __name__ == '__main__':
    import sys
    from pathlib import Path
    target = Path(sys.argv[1] if len(sys.argv) > 1 else '/app/server/dist/index.mjs')
    source = target.read_text(encoding='utf-8')
    patched = patch_node(source)
    if patched != source:
        target.write_text(patched, encoding='utf-8')
        print('patched', target)
    else:
        print('already patched', target)
