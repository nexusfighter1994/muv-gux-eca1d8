"""Wire the thumbnail directions (owner 2026-12-04) into the vf-custom build. Run in /opt/aufsetzen/vf-custom.
Edits apply.py (older-report path, both node() chains, ui()), both hook gates and node/custom.mjs.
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
# 1. older-report path: accept the two new keys for hook sets built before them
print(edit(ap,
    "        if 'fflow.fxEncodeWait' not in previous['report']:\n",
    "        if 'node.thumbnailDirections' not in previous['report']:\n"
    "            # Added 2026-12-04 (thumbnail-directions-install.py); node() installs it right behind the boot hot installs.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.thumbnailDirections': 'ok'}}\n"
    "        if 'ui.thumbnailDirections' not in previous['report']:\n"
    "            # Added 2026-12-04; ui() adds the form field script (ui/vf-thumb-directions.js) to index.html.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'ui.thumbnailDirections': 'ok'}}\n"
    "        if 'fflow.fxEncodeWait' not in previous['report']:\n"))
# 2. both node() chains: behind the boot hot installs
for indent, nxt in (('        ', 'write(bundle, text, crlf)'), ('    ', 'text, _rp_state')):
    print(edit(ap,
        f"{indent}note('node.bootHotInstalls', True)\n{indent}{nxt}",
        f"{indent}note('node.bootHotInstalls', True)\n"
        f"{indent}text = runpy.run_path(str(HERE / 'thumbnail-directions-install.py'))['patch_node'](text)\n"
        f"{indent}note('node.thumbnailDirections', True)\n"
        f"{indent}{nxt}"))
# 3. ui(): the form field script tag (the file itself is copied with the other ui/ files)
print(edit(ap,
    "        note('ui.inject', MARK in text, 'no </head>')\n",
    "        note('ui.inject', MARK in text, 'no </head>')\n"
    "    # 2026-12-04: form field \"Thumbnail-Vorgaben\" (ui/vf-thumb-directions.js, copied with the other ui files above).\n"
    "    text, crlf = read(index)\n"
    "    patched = runpy.run_path(str(HERE / 'thumbnail-directions-install.py'))['patch_html'](text)\n"
    "    if patched != text:\n"
    "        write(index, patched, crlf)\n"
    "    note('ui.thumbnailDirections', True)\n"))
# 4. hook gates (must stay identical)
for gate in (H / 'validate-hook-report.py', H / 'update-tools' / 'validate-hook-report.py'):
    print(edit(gate, '    "node.bootHotInstalls",\n    "ui.openaiImages",\n',
               '    "node.bootHotInstalls",\n    "node.thumbnailDirections",\n    "ui.openaiImages",\n    "ui.thumbnailDirections",\n'))
# 5. custom.mjs: import + export
cm = H / 'node' / 'custom.mjs'
print(edit(cm, "import thumbnailGuard from './thumbnail-guard.cjs';\n",
           "import thumbnailGuard from './thumbnail-guard.cjs';\nimport thumbnailDirections from './thumbnail-directions.cjs';\n"))
EXPORT = '''
// Thumbnail directions (thumbnail-directions-install.py, 2026-12-04): the queue payload field `thumbnailDirections`
// (form field ui/vf-thumb-directions.js) makes package 1 of the thumbnail writer follow the owner's directions; the
// reference thumbnail and the picture idea stay, and that thumbnail stays number 1 after the ranking.
// Knob /data/runtime/vf-thumbnail-directions.json {enabled, pinFirst, maxChars, role}.
export function wrapThumbnailDirections(original, native = {}) {
  if (typeof original !== 'function' || original.__vfThumbDirections) return original;
  const stats = globalThis.__vfThumbDirections?.stats || thumbnailDirections.newStats();
  const wrapped = thumbnailDirections.wrapSetGenerator(original, { ...native, stats });
  globalThis.__vfThumbDirections = { stats, version: thumbnailDirections.VERSION };
  return wrapped;
}
'''
t = cm.read_text(encoding='utf-8')
if 'export function wrapThumbnailDirections(' in t:
    print('unchanged')
else:
    cm.write_text(t.rstrip('\n') + '\n' + EXPORT, encoding='utf-8', newline='')
    print('edited')
