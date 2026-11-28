"""Thumbnail guard (2026-11-23): a vision check after every finished thumbnail variant that looks only for cut-off
headline text, wrong/garbled headline text and clear AI rendering errors, and fixes only those.

Owner: "beim thumbnails einen waechter einbauen der nach ki fehlern sowie auch abgeschnittenen texten sucht und diese
automatisch korrigiert ... Einfach nen llm vision call machen der nach sowas sucht und nur das behebt."
Logic in node/thumbnail-guard.cjs. Cut text at the top/bottom edge is first fixed by moving the 16:9 crop window inside
the uncropped image (the app centre-crops the 3:2 image and throws the strips away; the crop wrapper keeps them),
otherwise by "fix only this" edits on the free CLI-proxy image route. Every candidate is checked again and kept only
when it has fewer defects. This installer appends one tail hook that wraps the per-variant generator and the 16:9 crop.
Hot knob: /data/runtime/vf-thumbnail-guard.json.
"""
import re

MARKER = '/* vf-custom:thumbnail-guard-v1 */'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'thumbnail guard fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    variant = _one(r'async function ([\w$]+)\(\{variant:e,ctx:t,slug:r,jobId:n,refThumbnailLocalPath:o,kieAvailable:i,'
                   r'referenceUploads:[\w$]+,deps:[\w$]+,emit:[\w$]+,outDir:l=null\}\)', text, 'variant generator')
    paths = _one(r'let u=`\$\{e\.variant_type\|\|"variant"\}-\$\{e\.variant_id\?\?"0"\}`,d=l\|\|([\w$]+)\.binDir\(r\)', text, 'work dir')
    crop, probe = _one(r'async function ([\w$]+)\(e,\{ratio:t=[\w$]+\}=\{\}\)\{let r,n;try\{\(\{width:r,height:n\}=await ([\w$]+)\(e\)\)',
                       text, '16:9 crop')
    ffmpeg = _one(r'try\{await ([\w$]+)\(\["-i",e,"-vf",`crop=\$\{i\}:\$\{[\w$]+\}:\(iw-\$\{i\}\)/2:\(ih-\$\{[\w$]+\}\)/2`', text, 'crop ffmpeg')
    cli = _one(r'async function ([\w$]+)\(\{prompt:e,model:t=[\w$]+\([\w$]+\(\),"thumbnails","cliProxy"\)\.model', text, 'cli proxy image')
    paid = _one(r'function ([\w$]+)\(\{prompt:e,refImageLocalPath:t,targetPath:r,jobId:n,deps:o,emit:i\}\)\{\s*'
                r'(?:if|return )\(?typeof o\?\.editImage===?["\']function["\']', text, 'image edit')
    b64 = _one(r'function ([\w$]+)\(e,t="image/jpeg"\)\{return\[\{base64:', text, 'image base64')
    llm = _one(r',\{text:i\}=await ([\w$]+)\(\{role:"thumbnailValidator",(?:timeoutMs:[\w$]+\(\),)?system:void 0,user:o,images:e', text, 'llm call')
    sched = _one(r'await ([\w$]+)\.run\(n,"llm",\(\)=>[\w$]+\(\{images:[\w$]+\(p\),originalPrompt:f,jobId:n', text, 'scheduler')
    return {'variant': variant, 'paths': paths, 'crop': crop, 'probe': probe, 'ffmpeg': ffmpeg, 'cli': cli, 'paid': paid,
            'b64': b64, 'llm': llm, 'sched': sched}


def hook(n):
    return (f'{MARKER};(()=>{{try{{const g=__vfCustom.createThumbnailGuardHooks({{'
            f'check:async a=>(await {n["sched"]}.run(a.jobId,"llm",()=>{n["llm"]}({{role:a.role,system:a.system,user:a.user,'
            f'images:{n["b64"]}(a.file),json:!0,jobId:a.jobId,usageMeta:{{category:"thumbnails",segmentId:"thumbnail-set",'
            f'segmentType:"thumbnail",operation:"thumbnail-guard"}}}})))?.text,'
            f'editFree:a=>{n["sched"]}.run(a.jobId,"image",()=>{n["cli"]}({{prompt:a.prompt,refImageLocalPath:a.ref,'
            f'targetPath:a.target,jobId:a.jobId,operation:"thumbnail-edit",emit:a.emit,nextRoute:null}})),'
            f'editPaid:a=>{n["paid"]}({{prompt:a.prompt,refImageLocalPath:a.ref,targetPath:a.target,jobId:a.jobId,deps:a.deps,emit:a.emit}}),'
            f'probe:p=>{n["probe"]}(p),ffmpeg:x=>{n["ffmpeg"]}(x),binDir:s=>{n["paths"]}.binDir(s)}});'
            f'{n["variant"]}=g.wrapVariant({n["variant"]});{n["crop"]}=g.wrapCrop({n["crop"]});'
            '__vfCustom.report("thumbnailGuard",true)}catch(e){__vfCustom.report("thumbnailGuard",false,String(e))}})();')


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('thumbnail guard hook duplicated')
        return text
    return text + '\n' + hook(names(text)) + '\n'


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
