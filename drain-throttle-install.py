"""Drain throttle (2026-12-02, owner: VF website unreachable).

The scheduler drains a lane after every finished operation: sort all waiters, abort scan, admission loop. With
~3,850 ffmpeg waiters that was ~4.3 drains/s x 43 ms = 19 % of the API main thread (19:23Z probe). This installer
rebinds the lane drain to __vfCustom.wrapDrainThrottle (node/drain-throttle.cjs): lanes with >= 1000 waiters drain
at most once per second, a skipped drain schedules one redrain at the end of the gap. It goes right behind the
steps-parse-memo hook (steps-memo-install.py must be in place first).
Kill switch: /data/runtime/vf-drain-throttle.json {"enabled": false}.
"""
import re

MARKER = '/* vf-custom:drain-throttle-v1 */'
AFTER = 'catch(e){__vfCustom.report("stepsParseMemo",false,String(e))}'
ID = r'[\w$]+'


def names(text):
    # sk: per-lane re-entrancy guard around the drain
    sk = re.findall(r'async function (' + ID + r')\(e\)\{if\((' + ID + r')\.get\(e\)\)\{(' + ID + r')\.set\(e,!0\);return\}\2\.set\(e,!0\);'
                    r'try\{await (' + ID + r')\(e\)\}finally\{\2\.set\(e,!1\),\3\.get\(e\)&&\(\3\.set\(e,!1\),await \1\(e\)\)\}\}', text)
    if len(sk) != 1:
        raise RuntimeError(f'drain throttle fingerprint missing or ambiguous ({len(sk)}): lane drain guard')
    guard, _, _, drain = sk[0]
    head = re.findall(r'async function ' + re.escape(drain) + r'\(e\)\{let t=(' + ID + r')\(e\);if\((' + ID + r')\(t\),t\.waiters\.length===0\)'
                      r'\{t\.memoryBlocked=!1,t\.memoryWait=null;return\}', text)
    if len(head) != 1:
        raise RuntimeError(f'drain throttle fingerprint missing or ambiguous ({len(head)}): lane drain head')
    lane_state = head[0][0]
    # the drain must only be called by the guard (definition + one call)
    if len(re.findall(r'(?<![\w$.])' + re.escape(drain) + r'\(', text)) != 2:
        raise RuntimeError('drain throttle fingerprint mismatch: the lane drain has other callers')
    return {'guard': guard, 'drain': drain, 'laneState': lane_state}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('drain throttle hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('drain throttle needs the steps-parse-memo hook (steps-memo-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["drain"]}=__vfCustom.wrapDrainThrottle({n["drain"]},'
            f'{{waiters:e=>{n["laneState"]}(e).waiters.length,redrain:e=>{n["guard"]}(e)}});'
            '__vfCustom.report("drainThrottle",true)}'
            'catch(e){__vfCustom.report("drainThrottle",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
