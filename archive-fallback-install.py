"""Archive fallback for b_roll_video (2026-12-16).

Owner: "Ich würds archiv andersrum einbauen also fallback nachdem youtube nix fand" / "Ich meinte natürlich broll vid
(yt) dann storyblocks dann archiv" / "Und nach archiv die normale fallback kette" / "Geht das nicht hot?".

Logic in node/archive-fallback.cjs (hot-installed 2026-12-16 12:47:35Z with server-ops/archive-fallback-hot.mjs).
This installer appends one tail hook that wraps the segment renderer lookup (znc in 2026.12.08.13, cache map hht): the
b_roll_video renderer then gets a deps.searchAndAnalyze that runs the normal YouTube search first (archive off) and only
after NoVideoFoundError the bundle's own Destockd archive round (YouTube stubbed). Knob /data/runtime/vf-archive-fallback.json.
"""
import re

MARKER_V1 = '/* vf-custom:archive-fallback-v1 */'
MARKER = '/* vf-custom:archive-fallback-v2 */'   # v2 (16.12. ~20Z): also hands over the query writers for english-query-v1


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'archive fallback fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    lookup, cache = _one(r'async function ([\w$]+)\(e,t\)\{if\(t\?\.renderers\?\.\[e\]\)return t\.renderers\[e\];'
                         r'if\(([\w$]+)\.has\(e\)\)return \2\.get\(e\);', text, 'renderer lookup')
    search = _one(r'async function ([\w$]+)\(\{segment:e,videoBrief:t,language:r,usedBrollUrls:n=\[\],brollClaims:o,'
                  r'jobId:i,deps:a=\{\},deadlineMs:s,variant:c="bRollVideo"', text, 'b-roll search')
    # the error class is re-exported by several module namespaces; they must all name the same binding
    errors = set(re.findall(r'NoVideoFoundError:\(\)=>([\w$]+)', text))
    if len(errors) != 1:
        raise RuntimeError(f'archive fallback fingerprint missing or ambiguous ({len(errors)}): NoVideoFoundError export')
    error = errors.pop()
    # The b-roll renderer must still take its search from deps (u.searchAndAnalyze||EU) and the search must still have
    # the archive switch, the YouTube search and the follow-up query writer in its deps.
    if not re.search(r'\.searchAndAnalyze\|\|' + re.escape(search) + r'(?![\w$])', text):
        raise RuntimeError('archive fallback: renderer no longer takes deps.searchAndAnalyze')
    for key in ('a.experimentalDestockd??', 'a.searchYoutube||', 'a.ytQueryFallback||', 'a.chunkSearchTerms?.footageQueries'):
        if key not in text:
            raise RuntimeError('archive fallback: search deps key missing: ' + key)
    writers = re.findall(r'[,;{]j=a\.ytQueryWriter\|\|([\w$]+),W=a\.ytQueryFallback\|\|([\w$]+)[,;]', text)
    if len(set(writers)) != 1:
        raise RuntimeError(f'archive fallback fingerprint missing or ambiguous ({len(set(writers))}): query writers')
    writer, fallback = writers[0]
    return {'lookup': lookup, 'cache': cache, 'search': search, 'error': error, 'writer': writer, 'fallback': fallback}


def hook(n):
    return (f'{MARKER};(()=>{{try{{{n["lookup"]}=__vfCustom.wrapArchiveFallback({n["lookup"]},{{'
            f'cache:()=>{n["cache"]},search:(...a)=>{n["search"]}(...a),noVideo:()=>{n["error"]},'
            f'writer:(...a)=>{n["writer"]}(...a),fallbackWriter:(...a)=>{n["fallback"]}(...a)}});'
            '__vfCustom.report("archiveFallback",true)}catch(e){__vfCustom.report("archiveFallback",false,String(e))}})();')


def patch_node(text):
    if MARKER_V1 in text and MARKER not in text:   # upgrade: drop the v1 hook line, the v2 line replaces it
        text = '\n'.join(l for l in text.split('\n') if not l.startswith(MARKER_V1))
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('archive fallback hook duplicated')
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
