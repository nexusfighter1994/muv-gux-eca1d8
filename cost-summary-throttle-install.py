"""Cost summary throttle (2026-11-30): the app rebuilds a video's whole cost summary after every usage row; this
makes it at most one rebuild per 15 s per video, with one more when a window ends.

2026-11-30 11:34-11:48Z: the video db3aa71f (10,944 usage rows, 250,346 provider attempts) started again and
wrote 60-95 usage rows per minute. Each row rebuilt its summary over all of those rows (0.7 s), so the API main
thread was busy with nothing else: health checks timed out, docker reported unhealthy, dispatching stopped and
the server load fell from about 75 to 12. Logic in node/cost-recompute-throttle.cjs.
This installer rebinds the summary function and wraps the finishing step that needs a fresh summary. It goes
right behind the chunk-auth-retry hook (chunk-auth-retry-install.py must be in place first).
Hot knob: /data/runtime/vf-cost-summary.json.
"""
import re

MARKER = '/* vf-custom:cost-summary-throttle-v1 */'
AFTER = 'catch(e){__vfCustom.report("chunkAuthRetry",false,String(e))}'
ID = r'[\w$]+'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'cost summary throttle fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def _uses(name, text):
    return len(re.findall(r'(?<![\w$.])' + re.escape(name) + r'\(', text))


def names(text):
    # The function that computes the summary of one video and stores it in pipeline_jobs.cost_actual_json.
    summary = _one(r'function (' + ID + r')\(e\)\{let t=' + ID + r'\(e\);return ' + ID + r'\.prepare\(`UPDATE pipeline_jobs\s+SET cost_actual_json = @cost_actual_json,',
                   text, 'summary function')
    # It has exactly two callers: recordUsage (result unused) and the finishing step (result used).
    if _uses(summary, text) != 3:
        raise RuntimeError('cost summary throttle fingerprint missing or ambiguous: summary function is used elsewhere too')
    if len(re.findall(r'return e&&' + re.escape(summary) + r'\(e\),\{id:Number\(', text)) != 1:
        raise RuntimeError('cost summary throttle fingerprint missing or ambiguous: call after a usage row')
    call = r'let ' + ID + r'=' + re.escape(summary) + r'\(e\);if\(!' + ID + r'\.complete\)return null'
    if len(re.findall(call, text)) != 1:
        raise RuntimeError('cost summary throttle fingerprint missing or ambiguous: call in the finishing step')
    # The finishing step: a plain synchronous function that only works on a completed video. Several functions
    # start like this (the app runs more than one step when a video has finished); it is the one that holds the call.
    head = (r'function (' + ID + r')\(e,t=' + ID + r'\(\)\)\{let r=' + ID + r'\.prepare\("SELECT \* FROM queue_jobs WHERE id = \?"\)\.get\(e\),'
            r'n=' + ID + r'\.prepare\("SELECT \* FROM pipeline_jobs WHERE job_id = \?"\)\.get\(e\);'
            r'if\(!r\|\|!n\|\|r\.status!=="completed"\|\|n\.stage!=="completed"\)return null;')
    at = re.search(call, text).start()
    before = [found for found in re.finditer(head, text) if found.end() <= at]
    if not before:
        raise RuntimeError('cost summary throttle fingerprint missing or ambiguous (0): finishing step')
    start = before[-1]
    finishing = start.group(1)
    if text[max(0, start.start() - 6):start.start()].endswith('async '):
        raise RuntimeError('cost summary throttle fingerprint mismatch: the finishing step is async')
    between = text[start.end():at]
    if len(between) > 2000 or re.search(r'(?<![\w$])function\s+' + ID + r'\s*\(', between) or re.search(r'\bawait\b', between):
        raise RuntimeError('cost summary throttle fingerprint mismatch: the summary call is not inside the finishing step')
    if _uses(finishing, text) != 2:
        raise RuntimeError('cost summary throttle fingerprint missing or ambiguous: finishing step is used elsewhere too')
    return {'summary': summary, 'finishing': finishing}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('cost summary throttle hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('cost summary throttle needs the chunk-auth-retry hook (chunk-auth-retry-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["summary"]}=__vfCustom.wrapCostSummary({n["summary"]});'
            f'{n["finishing"]}=__vfCustom.wrapCostFinishing({n["finishing"]});__vfCustom.report("costSummaryThrottle",true)}}'
            'catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
