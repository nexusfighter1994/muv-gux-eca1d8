"""Wire the thumbnail safety net (owner 2026-12-20) into the vf-custom build. Run in /opt/aufsetzen/vf-custom (or the
local mirror). Edits apply.py (older-report path, both node() chains), both hook gates and node/custom.mjs.
Idempotent; raises on anchor drift."""
from pathlib import Path

H = Path('.')


def edit(path, old, new, count=1):
    t = path.read_text(encoding='utf-8')
    if new in t:
        return 'unchanged'
    n = t.count(old)
    if n != count:
        raise SystemExit(f'{path}: anchor found {n}x (want {count}): {old[:80]!r}')
    path.write_text(t.replace(old, new), encoding='utf-8', newline='')
    return 'edited'


ap = H / 'apply.py'
print(edit(ap,
    "        if 'node.sttGlitchRetry' not in previous['report']:\n",
    "        if 'node.thumbnailAlways' not in previous['report']:\n"
    "            # Added 2026-12-20 (thumbnail-always-install.py); node() installs it right behind the thumbnail directions.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.thumbnailAlways': 'ok'}}\n"
    "        if 'node.sttGlitchRetry' not in previous['report']:\n"))
for indent in ('        ', '    '):
    print(edit(ap,
        f"{indent}note('node.thumbnailDirections', True)\n{indent}text = runpy.run_path(str(HERE / 'stt-glitch-retry-install.py'))",
        f"{indent}note('node.thumbnailDirections', True)\n"
        f"{indent}# 2026-12-20 owner: thumbnails must always be made - without the reference if that run fails.\n"
        f"{indent}text = runpy.run_path(str(HERE / 'thumbnail-always-install.py'))['patch_node'](text)\n"
        f"{indent}note('node.thumbnailAlways', True)\n"
        f"{indent}text = runpy.run_path(str(HERE / 'stt-glitch-retry-install.py'))"))
for gate in (H / 'validate-hook-report.py', H / 'update-tools' / 'validate-hook-report.py'):
    print(edit(gate, '    "node.thumbnailDirections",\n    "node.sttGlitchRetry",\n',
               '    "node.thumbnailDirections",\n    "node.thumbnailAlways",\n    "node.sttGlitchRetry",\n'))
cm = H / 'node' / 'custom.mjs'
print(edit(cm, "import thumbnailDirections from './thumbnail-directions.cjs';\n",
           "import thumbnailDirections from './thumbnail-directions.cjs';\nimport thumbnailAlways from './thumbnail-always.cjs';\n"))
EXPORT = '''
// Thumbnail safety net (thumbnail-always-install.py, 2026-12-20, owner: thumbnails must always be made): wraps the
// thumbnail set generator outside the directions wrapper; a run with the reference that throws or makes nothing is
// repeated without the reference (title + script). Knob /data/runtime/vf-thumbnail-always.json. Stats __vfThumbAlways.
export function wrapThumbnailAlways(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbAlways) return original;
  const stats = globalThis.__vfThumbAlways?.stats || thumbnailAlways.newStats();
  const wrapped = thumbnailAlways.wrapSetGenerator(original, { ...native, stats });
  globalThis.__vfThumbAlways = { stats, version: thumbnailAlways.VERSION };
  return wrapped;
}
'''
t = cm.read_text(encoding='utf-8')
if 'export function wrapThumbnailAlways(' in t:
    print('unchanged')
else:
    cm.write_text(t.rstrip('\n') + '\n' + EXPORT, encoding='utf-8', newline='')
    print('edited')
