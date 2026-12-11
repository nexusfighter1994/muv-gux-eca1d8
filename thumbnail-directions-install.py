"""Thumbnail directions (2026-12-04): an extra input at queue time that tells thumbnail 1 what to do.

Owner: "bei unseren videos wo wir die thumbnails generieren noch einen zusaetzlichen eingabe machen wo wir das
thumbnail vorher schon directions geben koennen ... thumbnail text nach vorgabe ... generiert das als thumbnails 1 ...
Nutzt aber trotzdem die referenz und auch das bild was er sich ueberlegt ... zusaetzlich eingabe ... welche wir schon
beim video queuen eintragen koennen".

The queue payload field `thumbnailDirections` needs no server change to be stored: the app's payload normalizer keeps
unknown keys. Logic in node/thumbnail-directions.cjs; the form field is ui/vf-thumb-directions.js (apply.py ui()).
This installer appends one tail hook that wraps the thumbnail set generator (used by the thumbnails step and by
"regenerate thumbnails"): package 1 of the app's own writer is rewritten once to follow the directions and its
thumbnail stays number 1 after the ranking. Hot knob: /data/runtime/vf-thumbnail-directions.json.
"""
import re

MARKER = '/* vf-custom:thumbnail-directions-v1 */'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'thumbnail directions fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    # The set generator: reads ctx.deps in its first statement (the wrapper relies on that) and has db/jobId/emit.
    generator = _one(r'async function ([\w$]+)\(\{ctx:e,intake:t,slug:r,refThumbnailUrl:n,derivedFromReferenceVideo:o=!1,'
                     r'hookFrameReference:i=null,scopeId:a="thumbnails",outDir:s=null,persistEach:c=!0\}\)'
                     r'\{let\{jobId:l,emit:u,updateFields:d,setStageDetail:p,checkAbort:f,db:h,nowIso:m\}=e,g=e\.deps\|\|\{\},',
                     text, 'set generator head')
    # g (deps), t (intake) and l (jobId) are pinned by the generator head above; the other locals are the minifier's
    # (2026.12.08 swapped the description/title names).
    sched, writer = _one(r'execute:async\(\)=>typeof g\?\.thumbnailPromptWriter=="function"\?await g\.thumbnailPromptWriter\('
                         r'\{count:[\w$]+,language:t\.language,refThumbnailDescription:[\w$]+,refThumbnailTitle:[\w$]+,videoTitle:t\.videoTitle,'
                         r'videoScript:[\w$]+,jobId:l\}\):await ([\w$]+)\.run\(l,"llm",\(\)=>([\w$]+)\(\{count:[\w$]+,', text, 'writer call')
    _one(r'async function ' + re.escape(writer) + r'\(\{count:e=4,language:t,refThumbnailDescription:r,refThumbnailTitle:n,'
         r'videoTitle:o,videoScript:i,jobId:a\}=\{\}\)', text, 'writer head')
    llm = _one(r'\{text:[\w$]+\}=await ([\w$]+)\(\{role:"thumbnailPromptWriter",system:[\w$]+,user:[\w$]+,schema:', text, 'role call')
    # Finished thumbnails carry variantId / variantType (the pin after the ranking uses them).
    _one(r'message:`Picked the main thumbnail from the finished images: variant \$\{[\w$]+\[0\]\.variantId\?\?1\} first\.`', text, 'ranking order')
    _one(r'let [\w$]+=[\w$]+\.variantType\?`\$\{[\w$]+\.variantType\}-\$\{[\w$]+\.variantId\?\?[\w$]+\+1\}`:`source-\$\{[\w$]+\+1\}`', text, 'thumbnail label')
    # The app ends each image prompt with this sentence; the module keeps it in step with the directed text.
    _one(r'The thumbnail text is exactly "\$\{[\w$]+\}" \\u2014 spell it letter for letter, including every accent and umlaut, '
         r'and add no other headline text\.', text, 'text sentence')
    return {'generator': generator, 'sched': sched, 'writer': writer, 'llm': llm}


def hook(n):
    return (f'{MARKER};(()=>{{try{{{n["generator"]}=__vfCustom.wrapThumbnailDirections({n["generator"]},{{'
            f'writer:a=>{n["writer"]}(a),llm:a=>{n["llm"]}(a),runLlm:(j,f)=>{n["sched"]}.run(j,"llm",f)}});'
            '__vfCustom.report("thumbnailDirections",true)}catch(e){__vfCustom.report("thumbnailDirections",false,String(e))}})();')


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('thumbnail directions hook duplicated')
        return text
    return text + '\n' + hook(names(text)) + '\n'


UI_TAG = '    <script type="module" src="/assets/vf-thumb-directions.js?v=td1"></script>\n'


def patch_html(html):
    """index.html: load the form field script once (idempotent)."""
    if 'vf-thumb-directions.js' in html:
        return html
    if '</head>' not in html:
        raise RuntimeError('thumbnail directions: index.html has no </head>')
    return html.replace('</head>', UI_TAG + '</head>', 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
