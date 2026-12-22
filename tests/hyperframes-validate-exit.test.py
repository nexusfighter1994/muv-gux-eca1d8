"""python hyperframes-validate-exit.test.py [unpatched hyperframes cli.js]"""
import runpy, sys
from pathlib import Path
m = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'hyperframes-validate-exit-install.py')); patch = m['patch']
if len(sys.argv) > 1:
    base = Path(sys.argv[1]).read_text(encoding='utf-8')
else:
    base = '  let contrast;\n' + m['HEAD'] + ') {\n' + ''.join(a for a, _ in m['SWAPS']) + '}' + m['TAIL'] + ') {}\n' + m['FLOOR'][0]
new = patch(base); assert new != base and new.count(m['MARK']) == 1 and patch(new) == new and patch(new, True) == base and patch(base, True) == base
assert 'NAV_TIMEOUT_FLOOR_MS = 6e4' in new and new.index('vfBrowser.close()') < new.index('await server.close();', new.index(m['HEAD']))
for bad in ('', base.replace(m['SWAPS'][2][0], ''), base + m['HEAD']):
    try: patch(bad)
    except RuntimeError: continue
    raise AssertionError('must refuse')
print('hyperframes validate exit ok')
