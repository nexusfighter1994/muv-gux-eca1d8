"""Wire the STT single-letter glitch retry (owner 2026-12-05 "Ja mach so") into the vf-custom build.
Run in /opt/aufsetzen/vf-custom (or the local mirror). Edits apply.py (older-report path, both node() chains), both
hook gates and node/custom.mjs. Idempotent; raises on anchor drift."""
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
# 1. older-report path: accept the new key for hook sets built before it
print(edit(ap,
    "        if 'ui.thumbnailDirections' not in previous['report']:\n",
    "        if 'node.sttGlitchRetry' not in previous['report']:\n"
    "            # Added 2026-12-05 (stt-glitch-retry-install.py); node() installs it right behind the thumbnail directions.\n"
    "            prior_contract = {**prior_contract, 'report': {**prior_contract['report'], 'node.sttGlitchRetry': 'ok'}}\n"
    "        if 'ui.thumbnailDirections' not in previous['report']:\n"))
# 2. both node() chains: behind the thumbnail directions
for indent, nxt in (('        ', 'write(bundle, text, crlf)'), ('    ', 'text, _rp_state')):
    print(edit(ap,
        f"{indent}note('node.thumbnailDirections', True)\n{indent}{nxt}",
        f"{indent}note('node.thumbnailDirections', True)\n"
        f"{indent}text = runpy.run_path(str(HERE / 'stt-glitch-retry-install.py'))['patch_node'](text)\n"
        f"{indent}note('node.sttGlitchRetry', True)\n"
        f"{indent}{nxt}"))
# 3. hook gates (must stay identical)
for gate in (H / 'validate-hook-report.py', H / 'update-tools' / 'validate-hook-report.py'):
    print(edit(gate, '    "node.thumbnailDirections",\n    "ui.openaiImages",\n',
               '    "node.thumbnailDirections",\n    "node.sttGlitchRetry",\n    "ui.openaiImages",\n'))
# 4. custom.mjs: import + export
cm = H / 'node' / 'custom.mjs'
print(edit(cm, "import thumbnailDirections from './thumbnail-directions.cjs';\n",
           "import thumbnailDirections from './thumbnail-directions.cjs';\nimport sttGlitchRetry from './stt-glitch-retry.cjs';\n"))
EXPORT = '''
// STT single-letter glitch retry (stt-glitch-retry-install.py, 2026-12-05): a voiceover clip whose transcript came back
// as single letters is transcribed once more with the next STT provider (skipAi33pro); the new transcript is used only
// when it is clean. Knob /data/runtime/vf-stt-glitch-retry.json {enabled, windowSec, minEntries, minSingleShare}.
export function wrapSttGlitchRetry(original, native = {}) {
  if (typeof original !== 'function' || original.__vfSttGlitchRetry) return original;
  const stats = globalThis.__vfSttGlitchRetry?.stats || sttGlitchRetry.newStats();
  const wrapped = sttGlitchRetry.wrapClipTranscribe(original, { ...native, stats });
  globalThis.__vfSttGlitchRetry = { stats, version: sttGlitchRetry.VERSION };
  return wrapped;
}
'''
t = cm.read_text(encoding='utf-8')
if 'export function wrapSttGlitchRetry(' in t:
    print('unchanged')
else:
    cm.write_text(t.rstrip('\n') + '\n' + EXPORT, encoding='utf-8', newline='')
    print('edited')
