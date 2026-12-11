"""Thin native fallback-control adapter; authorization validation stays untouched."""
# 2026.12.08.13 names (2026.11.27.14: kOo, wa, Gsr, Vsr). The fixture keys axn/nc/Wxo/Kir are stable labels.
# The disposition function (Wxo) lost its llmCircuitWait option upstream; the segment loop (Kir) skips one more
# b_roll_image fallback. Both reviewed 2026-12-09 (claude-watch/up/contracts_remap.py).
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
MARKER = '/* vf-custom:render-prerequisite-v1 */'


def patch_node(text):
    contracts = json.loads((HERE / 'tests/fixtures/render-prerequisite-native.json').read_text())
    normalized = text.replace('\r\n', '\n')
    for name in ('axn', 'nc', 'Wxo', 'Kir'):
        original = contracts[name].replace('\r\n', '\n')
        if normalized.count(original) != 1:
            raise RuntimeError('Unreviewed native render prerequisite control: ' + name)
    if MARKER in text:
        return text
    return text + '\n' + MARKER + ''';(()=>{
const h=process.getBuiltinModule('module').createRequire(import.meta.url)('./vf-custom/render-prerequisite.cjs');
const c=h.install({axn:xqo,nc:Bi,Wxo:m4o},{enabled:()=>__vfCustom.modEnabled('renderPrerequisite')});
xqo=c.axn;Bi=c.nc;m4o=c.Wxo;__vfCustom.report('renderPrerequisite',true);
})();\n'''
