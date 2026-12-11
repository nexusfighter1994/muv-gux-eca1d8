"""Guard the voiceover alignment fallback against collapsed chunk timing (node/alignment-collapse-guard.cjs).

2026-12-09 (owner: "Kannst du das reparieren, sowas darf eigentlich nie passieren"): when the transcript cannot be matched,
the app interpolates chunk times between the chunks it did match. One wrong early match pushed every later chunk to
"previous + 0.01 s", so 85-182 chunks per video got ~0.1 s of audio and the videos could never finish. The hook wraps the
interpolation function (the one with the "timing_interpolated" warning) with the guard; it also gets the app's
proportional timing function as the last resort.

2026.12.08.13: both functions gained an onDiagnostics option (passed through by the wrappers, which forward the
caller's arguments untouched); the interpolation itself is unchanged upstream, so the guard is still needed.
"""
import re

MARKER = '/* vf-custom:alignment-collapse-guard-v1 */'


def _names(text):
    interp = re.findall(r'function ([\w$]+)\(\{words:[\w$]+,scriptChunks:[\w$]+,durationSeconds:[\w$]+,language:[\w$]+=null(?:,onDiagnostics:[\w$]+)?\}=\{\}\)', text)
    interp = [n for n in interp if re.search(r'function ' + re.escape(n) + r'\([^)]*\)\{[^}]{0,4000}?timing_interpolated', text, re.S)
              or 'timing_interpolated' in text[text.find('function ' + n + '('):text.find('function ' + n + '(') + 3000]]
    prop = re.findall(r'function ([\w$]+)\(\{scriptChunks:[\w$]+,durationSeconds:[\w$]+,language:[\w$]+\}\)\{return [\w$]+\(\{chunks:', text)
    if len(interp) != 1:
        raise RuntimeError('alignment interpolation function missing or ambiguous (%d)' % len(interp))
    if len(prop) != 1:
        raise RuntimeError('proportional alignment function missing or ambiguous (%d)' % len(prop))
    if not re.search(re.escape(interp[0]) + r'\(\{words:[\w$]+,scriptChunks:[\w$]+,durationSeconds:[\w$]+,language:[\w$]+(?:,onDiagnostics:[\w$]+)?\}\),[\w$]+=!0', text):
        raise RuntimeError('alignment interpolation call site drifted')
    return interp[0], prop[0]


ALIGN = '/* vf-custom:alignment-collapse-guard-align-v1 */'


def _align_hook(text):
    # v1b: the normal aligner, found through its partial call inside the interpolation function
    names = set(re.findall(r'([\w$]+)\(\{words:[\w$]+,scriptChunks:[\w$]+,throwIfUnmatched:!1,language:[\w$]+(?:,onDiagnostics:[\w$]+)?\}\)', text))
    if len(names) != 1:
        raise RuntimeError('normal alignment function missing or ambiguous (%d)' % len(names))
    name = names.pop()
    return (f'\n{ALIGN};try{{{name}=require("./vf-custom/alignment-collapse-guard.cjs").wrapAlign({name});'
            f'globalThis.__vfAlignGuardAlign={name};__vfCustom.report("alignmentCollapseGuardAlign",true)}}'
            'catch(e){__vfCustom.report("alignmentCollapseGuardAlign",false,String(e))}\n')


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('alignment collapse guard hook duplicated')
        if ALIGN in text:
            if text.count(ALIGN) != 1:
                raise RuntimeError('alignment collapse guard aligner hook duplicated')
            return text
        return text + _align_hook(text)
    interp, prop = _names(text)
    hook = (f'\n{MARKER};try{{{interp}=require("./vf-custom/alignment-collapse-guard.cjs").wrapInterpolate({interp},{prop});'
            f'globalThis.__vfAlignGuard={interp};__vfCustom.report("alignmentCollapseGuard",true)}}'
            'catch(e){__vfCustom.report("alignmentCollapseGuard",false,String(e))}\n')
    return text + hook + _align_hook(text)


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
