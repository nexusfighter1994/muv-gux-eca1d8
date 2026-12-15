"""Thumbnail fallback routes of the video pipeline (node/vf-thumbnail-fallback-fix.cjs, see there for the reasons).

Owner 2026-12-13: when the free CLI proxy cannot make a thumbnail, Openlux gpt-image-2.5-flare in native 16:9 comes before
Kie Nano Banana. Hot-only until then and lost with the update of 2026-12-08, hence part of the build now.
Runs after the openai-images, thumbnail-guard and media-fixes hooks. Every bundle function is found by a fingerprint; a
missing or ambiguous fingerprint stops the build.
"""
import re

MARKER = '/* vf-custom:thumbnail-fallback-fix-v2 */'


def _one(pattern, text, what):
    found = set(re.findall(pattern, text))
    if len(found) != 1:
        raise RuntimeError('%s missing or ambiguous (%d)' % (what, len(found)))
    return found.pop()


def _names(text):
    pipeline = _one(r'function ([\w$]+)\(\{kieAvailable:[\w$]+,replicateAvailable:[\w$]+=!![\w$]+\("replicate",\{pipelineId:"thumbnails"\}\)\?\.apiKey\}\)\{let ', text, 'pipeline thumbnail routes')
    studio = _one(r'([\w$]+)=__vfOpenAIImagesModule\.wrapThumbnailRoutes\(', text, 'studio thumbnail routes')
    variant = _one(r'async function ([\w$]+)\(\{variant:[\w$]+,ctx:[\w$]+,slug:[\w$]+,jobId:[\w$]+,refThumbnailLocalPath:', text, 'thumbnail variant generator')
    render = _one(r'async function ([\w$]+)\(\{route:[\w$]+,prompt:[\w$]+,aspectRatio:[\w$]+,referenceImagePaths:[\w$]+=\[\],referenceImageUrls:', text, 'image route renderer')
    body = text[text.find('async function ' + render + '('):][:6000]
    http = _one(r'let [\w$]+=await ([\w$]+)\(`\$\{[\w$]+\}/images/\$\{', body, 'image HTTP helper')
    if 'v.append("size",' not in body and not re.search(r'\.append\("size",[\w$]+==="9:16"\?"1024x1536"', body):
        raise RuntimeError('Openlux edit size changed: review native 16:9 thumbnails')
    if "m.provider==='openaiImages'||m.provider==='openlux'" not in text:
        raise RuntimeError('pipeline thumbnail generator no longer handles Openlux routes')
    deps = _one(r'const dependencies=(\{enabled,getCredential:\(name,lane\)=>[\w$]+\(name,\{pipelineId:lane\}\),\s*order:[^\n]+\n\s*openluxEnabled:[^\n]+\});', text, 'openai-images dependencies')
    return pipeline, studio, variant, render, http, re.sub(r'\s*\n\s*', '', deps)


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('thumbnail fallback hook duplicated')
        return text
    pipeline, studio, variant, render, http, deps = _names(text)
    return text + (
        f'\n{MARKER};(()=>{{try{{'
        "const enabled=()=>__vfCustom.modEnabled('openaiImages');"
        'require("./vf-custom/vf-thumbnail-fallback-fix.cjs").install({'
        f'getMYn:()=>{pipeline},setMYn:f=>{{{pipeline}=f}},getWFa:()=>{studio},setWFa:f=>{{{studio}=f}},'
        f'getOes:()=>{variant},setOes:f=>{{{variant}=f}},'
        f'getImage:()=>({{render:{render},http:{http}}}),setImage:o=>{{{render}=o.render;{http}=o.http}},'
        f'deps:{deps}}});'
        '__vfCustom.report("thumbnailFallbackFix",true)}catch(e){__vfCustom.report("thumbnailFallbackFix",false,String(e))}})();\n')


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
