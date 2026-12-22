"""python hyperframes-shm.test.py [unpatched hyperframes cli.js]"""
import runpy, sys
from pathlib import Path
m = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'hyperframes-shm-install.py')); patch = m['patch']
start = 'browser = await ppt.launch({ headless: true, args: [...fingerprint.args],\n timeout: fingerprint.browserTimeoutMs,\n '
base = Path(sys.argv[1]).read_text(encoding='utf-8') if len(sys.argv) > 1 else start + m['OLD'] + '});\n' + start + m['OLD'] + '});\n'
if len(sys.argv) < 2: base += 'const chromeBrowser = ' + m['CHECK_OLD'] + 'headless: true });\n'
base = patch(base, True); k = base.count(m['CHECK_OLD']); assert k <= 1
new = patch(base); assert new != base and new.count(m['MARK']) == 2 + k and patch(new) == new and patch(new, True) == base and patch(base, True) == base
assert new.count('env: ' + m['ENV']) == 2 + k and 'vf-hyperframes-shm.off' in m['ENV']
for bad in ('', base.replace(m['OLD'], '', 1), base + m['OLD'], base.replace('ppt.launch({', 'x({')):
    try: patch(bad)
    except RuntimeError: continue
    raise AssertionError('must refuse')
half = new.replace(m['CHECK_NEW'], m['CHECK_OLD']); assert patch(half) == new and patch(base.replace(m['CHECK_OLD'], '')).count(m['MARK']) == 2
print('hyperframes shm ok, validate' if k else 'hyperframes shm ok')
