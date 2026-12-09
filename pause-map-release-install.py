"""Pause map release (2026-11-30): when the app pauses a running video, the video's WAITING 3D map renders are
handed back too, so the pause can finish.

2026-11-30: db3aa71f stayed in "pausing" for 114 minutes. The pause action sweeps the lanes but not the serial
queue of 3D map renders (51-56 waiting, about one per 80 s); the video's run could not end before its queued
map had its turn, the video could not be resumed and held a video slot. Handing the one waiting map back with
the app's own function ended the pause within two seconds. Logic in node/pause-map-release.cjs.
This installer wraps the pause action and gives it the app's function that cancels the waiting maps of one
video. It goes right behind the cost-summary-throttle hook (cost-summary-throttle-install.py must be in place).
"""
import re

MARKER = '/* vf-custom:pause-map-release-v1 */'
AFTER = 'catch(e){__vfCustom.report("costSummaryThrottle",false,String(e))}'
ID = r'[\w$]+'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'pause map release fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    # The pause action of the queue: a plain synchronous function that answers {ok, status}.
    head = (r'function (' + ID + r')\(e\)\{let t=' + ID + r'\(e\);if\(!t\)return\{ok:!1,status:404,error:"Queue job not found"\};'
            r'if\(!\["queued","running"\]\.includes\(t\.status\)\)return\{ok:!1,status:409,error:"Only queued or running jobs can be paused"\}')
    pause = _one(head, text, 'pause action')
    start = re.search(head, text)
    if text[max(0, start.start() - 6):start.start()].endswith('async '):
        raise RuntimeError('pause map release fingerprint mismatch: the pause action is async')
    # It marks a running video as "pausing" and sweeps its waiting lane requests with a "paused" error.
    body = text[start.end():start.end() + 2600]
    if '"pausing":"paused"' not in body or 'name="PipelinePausedError"' not in body:
        raise RuntimeError('pause map release fingerprint mismatch: the pause action does not set "pausing"')
    # The app's own function that cancels the WAITING map renders of one video (used when a video ends).
    release = _one(r'function (' + ID + r')\(e,t\)\{let r=0;for\(let n of\[\.\.\.' + ID + r'\]\)n\.jobId===e&&n\.cancel\(t,\{source:"job_abort"\}\)&&\(r\+=1\);return r\}',
                   text, 'waiting map cancel function')
    return {'pause': pause, 'release': release}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('pause map release hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('pause map release needs the cost-summary-throttle hook (cost-summary-throttle-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["pause"]}=__vfCustom.wrapPauseMapRelease({n["pause"]},{{release:(e,t)=>{n["release"]}(e,t)}});'
            '__vfCustom.report("pauseMapRelease",true)}'
            'catch(e){__vfCustom.report("pauseMapRelease",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
