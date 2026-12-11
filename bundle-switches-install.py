"""Owner switches of 02./03.12.2026 that were only edited into the running container's bundle (wired 2026-12-03,
owner: "Alle unsere änderungen müssen ins build script"). Same text as on disk in the live container since then.

1. no-fail-pause-v1 (02.12., owner: no pause without his yes): a failed video no longer pauses the whole queue
   (stock markJobFailed calls the queue pause with pause=true). Back on: globalThis.__vfFailPause = true.
2. cjk-image-query-english-v2 (02.12., owner: Korean video search): image search terms for Korean/Japanese/Chinese
   scripts are written in English (non-adaptive); Bing answers nothing for CJK terms. Off: globalThis.__vfCjkImageQueryEnglish = false.
3. fish-s3-list (03.12., owner: "nur noch 3 free nutzen s3-pro-free"): the Fish voice picker offers "S3 Pro (Free)"
   first instead of "S2.1 Pro (Free)" (the resolver node/fish-free.mjs already returns s3-pro-free).
   Native since 2026.12.08 (the stock list has S3 Pro (Free)); the patch only runs on older bundles.

Each patch checks its fingerprint (exactly one match) and raises otherwise, so a changed upstream bundle stops the build.
Already patched text is left alone. Usage in apply.py node(): text = patch_node(text) -> (text, applied names).
"""
import re

ID = r'[\w$]+'

NO_FAIL_MARK = '/* vf-custom:no-fail-pause-v1 owner 02.12.2026 */'
NO_FAIL_RE = re.compile(
    r'(WHERE id = @id`\)\.run\(\{id:e,error:t,completed_at:n,updated_at:n\}\),r&&)(' + ID + r')(\(!0\))(,)')

CJK_MARK = 'vf-custom:cjk-image-query-english-v2'
CJK_RE = re.compile(
    r'(async function ' + ID + r'\(\{context:e,srtSegment:t,videoBrief:r,language:n,jobId:o,adaptive:i,variant:a,'
    r'avoid:s,topic:c=null\}=\{\}\)\{)(let l=' + ID + r'\(i\),u=' + ID + r'\(\{adaptive:l,topic:!!c\}\))')
CJK_CODE = ('globalThis.__vfCjkImageQueryEnglish!==!1&&/^(korean|japanese|chinese|ko|ja|zh|zh-cn|zh-tw|zh-hans|zh-hant)$/i'
            '.test(String(n||"").trim())&&(n="English",i=!1)/* ' + CJK_MARK
            + ' owner 02.12.2026: CJK scripts -> English image search terms */;')

FISH_NEW = '{id:"s3-pro-free",name:"S3 Pro",badge:"Free"}'
# 2026.12.08 lists S3 Pro (Free) natively (and no longer hides free models after an end date); nothing to patch then.
FISH_NATIVE = '{id:"s3-pro-free",name:"S3 Pro",badge:"Free",free:!0}'
FISH_RE = re.compile(r'(' + ID + r'=\[)\{id:' + ID + r',name:"S2\.1 Pro",badge:"Free",free:!0\}(,\{id:"s2\.1-pro",name:"S2\.1 Pro"\})')


def _one(rx, text, what):
    found = list(rx.finditer(text))
    if len(found) != 1:
        raise RuntimeError(f'bundle switches: {what} fingerprint missing or ambiguous ({len(found)})')
    return found[0]


def patch_no_fail_pause(text):
    if NO_FAIL_MARK in text:
        return text
    m = _one(NO_FAIL_RE, text, 'no-fail-pause (markJobFailed queue pause)')
    new = m.group(1) + 'globalThis.__vfFailPause===!0&&' + m.group(2) + m.group(3) + NO_FAIL_MARK + m.group(4)
    return text[:m.start()] + new + text[m.end():]


def patch_cjk_image_query(text):
    if CJK_MARK in text:
        return text
    m = _one(CJK_RE, text, 'cjk-image-query (image query agent)')
    return text[:m.start()] + m.group(1) + CJK_CODE + m.group(2) + text[m.end():]


def patch_fish_s3_list(text):
    if FISH_NEW in text or text.count(FISH_NATIVE) == 1:
        return text
    m = _one(FISH_RE, text, 'fish-s3-list (Fish model list)')
    return text[:m.start()] + m.group(1) + FISH_NEW + m.group(2) + text[m.end():]


def patch_node(text):
    for fn in (patch_no_fail_pause, patch_cjk_image_query, patch_fish_s3_list):
        text = fn(text)
    for mark in (NO_FAIL_MARK, CJK_MARK):
        if text.count(mark) != 1:
            raise RuntimeError(f'bundle switches: {mark} present {text.count(mark)} times after patch')
    if text.count(FISH_NEW) + text.count(FISH_NATIVE) != 1:
        raise RuntimeError('bundle switches: Fish S3 Pro (Free) list entry missing or duplicated after patch')
    return text


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
