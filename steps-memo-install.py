"""Steps-JSON parse memo (2026-12-02, owner: "die api soll sogut wie immer sauber sein").

Every progress update of a video (ud() -> O_e() -> progress builder) read pipeline_jobs.steps_json (390-955 KB)
and ran JSON.parse on it only to read each step's status. 02.12. 18:09Z: 36 % of the API main thread plus 21 %
garbage collection while three videos planned their chunks; the HTTP accept queue stood at 512/511 for 30+ min.
This installer rebinds the progress builder's steps parser to __vfCustom.wrapStepsParse (node/steps-parse-memo.cjs):
a slim {step: {status}} object cached per distinct steps_json text. It goes right behind the sse-data-detector hook
(sse-data-detector-install.py must be in place first). Kill switch: /data/runtime/vf-steps-memo.json {"enabled": false}.
"""
import re

MARKER = '/* vf-custom:steps-parse-memo-v1 */'
AFTER = 'catch(e){__vfCustom.report("sseDataDetector",false,String(e))}'
ID = r'[\w$]+'


def _uses(name, text):
    return len(re.findall(r'(?<![\w$.])' + re.escape(name) + r'\(', text))


def names(text):
    # The progress builder: destructures pipelineRow/chunks/segments/plannedCheckpointIds and parses steps_json.
    head = (r'function (' + ID + r')\(\{pipelineRow:e,chunks:t=\[\],segments:r=\[\],plannedCheckpointIds:n=new Set\}=\{\}\)\{'
            r'let o=e\?\.stage\|\|"pending",i=(' + ID + r')\(e\?\.steps_json,\{\}\)')
    found = re.findall(head, text)
    if len(found) != 1:
        raise RuntimeError(f'steps parse memo fingerprint missing or ambiguous ({len(found)}): progress builder')
    builder, parser = found[0]
    defs = re.findall(r'function ' + re.escape(parser) + r'\(e,t=\{\}\)\{try\{return e\?JSON\.parse\(e\):t\}catch\{return t\}\}', text)
    if len(defs) != 1:
        raise RuntimeError(f'steps parse memo fingerprint missing or ambiguous ({len(defs)}): steps parser')
    # definition + the one call in the progress builder; any other caller would see the slim object
    if _uses(parser, text) != 2:
        raise RuntimeError('steps parse memo fingerprint mismatch: the steps parser has other callers')
    # the builder only reads .status and != null of the parsed steps
    start = text.index('function ' + builder + '(')
    end = text.index('function ', start + 20)
    body = text[start:end]
    if re.search(r'(?<![\w$.])i\.(?!finalAssembly!=null|chunkRender!=null)', body) or 'i?.[y]?.status' not in body:
        raise RuntimeError('steps parse memo fingerprint mismatch: the progress builder reads more than step status')
    return {'builder': builder, 'parser': parser}


def patch_node(text):
    if MARKER in text:
        if text.count(MARKER) != 1:
            raise RuntimeError('steps parse memo hook duplicated')
        return text
    n = names(text)
    if text.count(AFTER) != 1:
        raise RuntimeError('steps parse memo needs the sse-data-detector hook (sse-data-detector-install.py) exactly once')
    hook = (f';{MARKER}try{{{n["parser"]}=__vfCustom.wrapStepsParse({n["parser"]});__vfCustom.report("stepsParseMemo",true)}}'
            'catch(e){__vfCustom.report("stepsParseMemo",false,String(e))}')
    return text.replace(AFTER, AFTER + hook, 1)


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    print(names(src))
    if len(sys.argv) > 2:
        out = patch_node(src)
        open(sys.argv[2], 'w', encoding='utf-8', newline='').write(out)
        print('written', sys.argv[2], len(out) - len(src), 'bytes added')
