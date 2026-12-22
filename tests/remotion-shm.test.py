"""python remotion-shm.test.py [folder with an unpatched dist/esm/index.mjs and dist/browser/BrowserRunner.js]"""
import runpy, sys
from pathlib import Path
m = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'remotion-shm-install.py')); patch = m['patch']
base = 'x env: process.env,\n' + m['SPAWN'] + '\n    stdio,\n    env: process.env,\n  });\n' + ' ' * 1500 + '\nother env: process.env,\n'
new = patch(base); assert new.count(m['MARK']) == 1 and patch(new) == new and patch(new, True) == base and patch(base, True) == base
assert new.startswith('x env: process.env,\n') and new.endswith('other env: process.env,\n'), 'only the browser start may change'
for bad in ('', base + m['SPAWN'], m['SPAWN'] + '\n env: other,\n'):
    try: patch(bad)
    except RuntimeError: continue
    raise AssertionError('must refuse')
if len(sys.argv) > 1:
    for n in ('dist/esm/index.mjs', 'dist/browser/BrowserRunner.js'):
        t = (Path(sys.argv[1]) / n).read_text(encoding='utf-8'); assert patch(patch(t), True) == t and patch(t) != t
print('remotion shm ok')
