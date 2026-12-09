#!/usr/bin/env python3
"""Adds the export `wrapChunkAuthRetry` to node/custom.mjs (2026-11-30, chunk-auth-retry-install.py).
Idempotent. Usage: custom-chunk-auth-wire.py <custom.mjs> [--write]"""
import sys

IMPORT_AFTER = "import authRetry from './auth-retry.cjs';\n"
IMPORT = "import chunkAuthRetry from './chunk-auth-retry.cjs';\n"
BEFORE = "export function installJobPriority(native) {"
EXPORT = '''// Render-authorization retry for whole chunks (chunk-auth-retry-install.py, 2026-11-30): a chunk whose segments
// are done waits and runs its remaining steps again when the app's render authorization is temporarily
// unavailable, instead of being rejected and failing the video when the chunkRender step ends. Nothing about the
// authorization is touched. Any failure here keeps the native chunk worker.
export function wrapChunkAuthRetry(original, native = {}) {
  if (typeof original !== 'function' || original.__vfChunkAuthRetry) return original;
  const patient = typeof native.patient === 'function' ? native.patient : null;
  const wrapped = chunkAuthRetry.wrapChunk(original, { patient });
  globalThis.__vfChunkAuthRetry = { stats: wrapped.stats, version: chunkAuthRetry.VERSION };
  return wrapped;
}

'''


def patch(text):
    if 'export function wrapChunkAuthRetry(' in text:
        if IMPORT not in text:
            raise SystemExit('STOP: export present but import missing')
        return text
    if text.count(IMPORT_AFTER) != 1 or text.count(BEFORE) != 1:
        raise SystemExit('STOP: anchors not found exactly once (%d, %d)' % (text.count(IMPORT_AFTER), text.count(BEFORE)))
    text = text.replace(IMPORT_AFTER, IMPORT_AFTER + IMPORT, 1)
    return text.replace(BEFORE, EXPORT + BEFORE, 1)


if __name__ == '__main__':
    path = sys.argv[1]
    source = open(path, encoding='utf-8', newline='').read()
    out = patch(source)
    if '--write' in sys.argv and out != source:
        open(path, 'w', encoding='utf-8', newline='').write(out)
    print('changed' if out != source else 'already wired', len(out) - len(source), 'bytes')
