"""Boot block test for leaderboard-offload-install.py (run in the container: python3 is not there, so this writes a JS
file that node runs). usage: python leaderboard-offload-boot.test.py <bundle> <outdir> <tsi-src.txt>
1) names() on the real bundle, patch_node twice (idempotent), node --check on the patched bundle;
2) the block with the real names runs against stand-ins (a temp DB with the bundle's DB name, tsi copied from the
   bundle text, esi, aOc) and installs __vfLeaderboardOffload; the knob off switch keeps it out.
"""
import runpy, subprocess, sys, os, json
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
inst = runpy.run_path(str(HERE / 'leaderboard-offload-install.py'))
bundle, out = sys.argv[1], Path(sys.argv[2])
text = open(bundle, encoding='utf-8').read()
n = inst['names'](text)
print('names', n)
p1 = inst['patch_node'](text)
assert p1 != text and inst['patch_node'](p1) == p1, 'not idempotent'
(out / 'patched.mjs').write_text(p1, encoding='utf-8')
print('patched', len(text), '->', len(p1))
# tsi source exactly as the live process has it: String(tsi) read by leaderboard-offload-hot.mjs probe
tsi_src = open(sys.argv[3], encoding='utf-8').read()
assert tsi_src.startswith('function ' + n['tsi'] + '({timeZone'), 'tsi file does not match'
esi_val = json.loads(text[text.index(n['esi'] + '="') + len(n['esi']) + 1:].split('",', 1)[0] + '"')
block = inst['BLOCK'].replace('__DB__', n['db']).replace('__TSI__', n['tsi']).replace('__ESI__', n['esi']).replace('__AOC__', n['aOc'])
js = f'''
const Database = require("/app/node_modules/better-sqlite3");
globalThis.__vfCustom = {{ report: (k, ok, v) => {{ globalThis.__rep = [k, ok, v]; }} }};
var {n['db']} = new Database(process.argv[2]);
{tsi_src}
var {n['esi']} = {json.dumps(esi_val)};
function {n['aOc']}() {{ return "2026-12-01T00:00:00Z"; }}
{block}
setTimeout(() => {{
  const s = globalThis.__vfLeaderboardOffload, b = globalThis.__vfLeaderboardOffloadBoot;
  console.log(JSON.stringify({{ boot: b && b.status, installed: !!s, report: globalThis.__rep, startDelayMs: s && s.startDelayMs,
    wrapped: !!{n['db']}.prepare.__vfLeaderboardOffload }}));
  if (s) s.stop();
}}, 300);
'''
(out / 'boot-block.cjs').write_text(js, encoding='utf-8')
print('written', out / 'boot-block.cjs')
