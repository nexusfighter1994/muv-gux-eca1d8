"""STT single-letter glitch retry (2026-12-05).

Owner: "Ja mach so" to: when speech-to-text returns single letters, transcribe once more instead of letting the video
fail. The voiceover STT (ai33pro) now and then returns one entry per letter for a stretch of audio; the app's per-clip
check only looks at time coverage, the later script coverage check then fails the tts step (81-84 % < 85 %) and every
retry regenerates the voiceover. Logic in node/stt-glitch-retry.cjs; knob /data/runtime/vf-stt-glitch-retry.json.

This installer appends one tail hook that wraps the per-clip transcription (nHt in 2026.11.27.14, called by the
voiceover transcription for every clip and by its coverage repair): a clip with a single-letter window is transcribed
once more with skipAi33pro (the next STT provider, as the app's own alignment repair does) and the new transcript is
used only when it is clean.
"""
import re

MARKER = '/* vf-custom:stt-glitch-retry-v1 */'


def _one(pattern, text, what):
    found = re.findall(pattern, text)
    if len(found) != 1:
        raise RuntimeError(f'stt glitch retry fingerprint missing or ambiguous ({len(found)}): {what}')
    return found[0]


def names(text):
    clip = _one(r'async function ([\w$]+)\(\{providers:e,clip:t,language:r,jobId:n,expectedText:o,requireCoverage:i=!0,'
                r'skipAi33pro:a=!1,workDir:s=null,repairDepth:c=0\}\)\{if\(!i\)return [\w$]+\.run\(n,"stt",\(\)=>'
                r'e\.stt\.transcribe\(\{audioPath:t\.path,language:r,jobId:n,knownText:o,text:o,skipAi33pro:a\}\)\)',
                text, 'per-clip transcription head')
    # Inside it: the retry loop switches to the next provider from attempt 2 on, and warns through the app logger.
    log = _one(r'skipAi33pro:a\|\|f>1\}\)\);d=h\|\|d;let m=[\w$]+\(h,r\);if\(m\)return m;if\(u=[\w$]+\(\{words:h\?\.words,'
               r'durationSeconds:l\}\),!u\)return h;([\w$]+)\.warn\(\{jobId:n,clipIndex:t\.index,attempt:f,', text, 'retry loop')
    # The whole-voiceover transcription calls it once per clip.
    _one(r'let b=await ' + re.escape(clip) + r'\(\{providers:e,clip:g,language:r,jobId:n,expectedText:a,requireCoverage:s,'
         r'skipAi33pro:c,workDir:i\}\)', text, 'clip call')
    return {'clip': clip, 'log': log}


def hook(n):
    return (f'{MARKER};(()=>{{try{{{n["clip"]}=__vfCustom.wrapSttGlitchRetry({n["clip"]},{{'
            f'log:(l,o,m)=>(l==="info"?{n["log"]}.info(o,m):{n["log"]}.warn(o,m))}});'
            '__vfCustom.report("sttGlitchRetry",true)}catch(e){__vfCustom.report("sttGlitchRetry",false,String(e))}})();')


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('stt glitch retry hook duplicated')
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
