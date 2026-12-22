"""OpenSpeaker (AI33Pro) status poll: 30 s instead of 15 min after one network error (2026-12-21).

Owner: "Schau ob das fuer uns relevant ist" (finding from the test VidForge). In the stock TTS task poll (2026.12.08.13
bundle: vza), a network error, timeout or 5xx on the status request sets the next wait to tHn = 900*1e3 (15 min), so one
short blip adds up to 15 min to the voiceover step. Our event log: 12 such waits since 14.12. (10 on 14.12., 1 on
18.12., 1 on 19.12.).

Change: only the WAIT after such an error becomes 30 s. The task is never resubmitted; the outage allowance stays as
stock (each error still adds tHn to the extra time, capped by hza = 2 h, on top of the 30-min base), 429 and other
errors are unchanged. Module constant -> no hot change; active from the next API start (live disk bundle patched too).
Rollback: the bundle backup, or rebuild without this installer.
"""
import re

MARKER = '/* vf-custom:openspeaker-poll-30s-v1 */'

RX = re.compile(
    r'(catch\(u\)\{if\(![\w$]+\(u\)\)throw u;if\([\w$]+\(u\)\?\(a=)([\w$]+)(,i=Math\.min\(i\+\2,[\w$]+\)\):a=Math\.min\(a\+[\w$]+,[\w$]+\),'
    r'Date\.now\(\)>=o\+i\)throw new Re\(\{code:"timeout",provider:"ai33pro",message:`AI33Pro task \$\{t\} timed out while its status endpoint was unavailable`)')


def patch_node(text):
    if MARKER in text:
        return text
    found = RX.findall(text)
    if len(found) != 1:
        raise RuntimeError(f'openspeaker poll 30s: fingerprint missing or ambiguous ({len(found)})')
    name = found[0][1]
    if len(re.findall(r'(?<![\w$.])' + re.escape(name) + r'=900\*1e3[,;]', text)) != 1:
        raise RuntimeError('openspeaker poll 30s: outage wait constant is not 900*1e3 (15 min)')
    out, n = RX.subn(lambda m: m.group(1) + '3e4' + MARKER + m.group(3), text)
    if n != 1:
        raise RuntimeError('openspeaker poll 30s: replace failed')
    return out


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
