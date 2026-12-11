"""Restart pack 2026-11-12 (owner: "A, wenn mal ein paar Videos fertig sind den Neustart machen").

Takes effect only at the next API start. Three text patches:

1. index.mjs (bundle): SigLIP rank deadlines of the current build
     thumbnail rank  deadlineTs:Date.now()+3e4   -> +9e4   (30 s -> 90 s)
     shot rank       deadlineTs:Date.now()+12e4  -> +24e4  (120 s -> 240 s)
   On 12.11. ranks that the Home GPU finished late were thrown away at exactly 30 s / 120 s (12 % at
   concurrency 20), recomputed natively and the segment searched again. The runSeparate budget stays 300 s.
2. vf-custom/home-siglip.mjs: isHomeSiglipEmbedCallback matches callbacks by exact source text, so the two
   patched callbacks are ADDED to its list (the old ones stay: the module works with either bundle).
3. vf-custom/home-motion-dispatch.cjs: the RAM-budget estimate of a Home motion render 1024 -> 256 MB
   (new ESTIMATE_MB; STAGING_MB stays 1024 for the real-MemAvailable guard). It reserved 1024 MB of the
   server RAM budget although it renders on the Home PC; measured 12.11.: its dispatcher
   (pc_scene_graphics_cli.py) holds 41 MB RSS (16 processes, max 46 MB). 8-9 scopes kept ~8-9 GB of the
   51 GB budget and the native ffmpeg lane ran 7-12 of 16 slots with 600-1400 queued.

2026-12-09 (upstream 2026.12.08.13): the thumbnail hint has no fixed deadline any more (hint ceiling + abort signal),
so only the footage-reuse rank is raised there; patch_bundle() finds the callbacks by shape instead of by the
list in home-siglip.mjs and refuses a bundle whose resulting callback that list does not know.

Usage:
  python3 restart-pack-install.py bundle <index.mjs> <home-siglip.mjs>     # patch a bundle file in place
  python3 restart-pack-install.py siglip <home-siglip.mjs> [...]
  python3 restart-pack-install.py motion <home-motion-dispatch.cjs> [...]
  python3 restart-pack-install.py motion-test <home-motion-dispatch.test.cjs> [...]
Idempotent. Callers keep the backups (see /opt/aufsetzen/vf-custom/backups/before-restart-pack-20261112).
"""
import re
import sys
from pathlib import Path

MOTION_MARK = 'vf-custom:motion-staging-256-v1'
MOTION_OLD = "const STAGING_MB = 1024, FLOOR_MB = 4096, MAX_RECOVERING = 2;\n"
MOTION_NEW = (MOTION_OLD +
              "// " + MOTION_MARK + " (2026-11-12): the RAM-budget estimate of a Home motion render is 256 MB, not\n"
              "// STAGING_MB. Its server side is the dispatcher CLI (41 MB RSS measured, max 46 MB); 1024 MB per scope\n"
              "// kept 8-9 GB of the budget. STAGING_MB still guards real MemAvailable when admitting new scopes.\n"
              "const ESTIMATE_MB = 256;\n")
MOTION_USE_OLD = "return request.resourceKey==='motionHome'?{...result,mb:STAGING_MB}:result;"
MOTION_USE_NEW = "return request.resourceKey==='motionHome'?{...result,mb:ESTIMATE_MB}:result;"
SIGLIP_MARK = 'vf-custom:siglip-rank-deadlines-v1'


def callbacks(siglip_text):
    """The two current-build embedAndRank callbacks as home-siglip.mjs lists them, with their new forms."""
    found = {}
    for line in siglip_text.split('\n'):
        s = line.strip()
        if not ((s.startswith("'()=>(a.embedAndRank||DG)(") or s.startswith('"()=>(a.embedAndRank||DG)(')) and (s.endswith("',") or s.endswith('",'))):
            continue
        body = s[1:-2]
        if body.endswith('deadlineTs:Date.now()+3e4})'):
            found['thumb'] = (line, body, body[:-len('+3e4})')] + '+9e4})')
        elif body.endswith('deadlineTs:Date.now()+12e4})'):
            found['shot'] = (line, body, body[:-len('+12e4})')] + '+24e4})')
    if set(found) != {'thumb', 'shot'}:
        raise SystemExit(f'home-siglip.mjs: expected the two I9 callbacks, found {sorted(found)}')
    return found


def patch_siglip(text):
    if SIGLIP_MARK in text:
        return text, 'already'
    out = text
    for key, (line, old, new) in callbacks(text).items():
        if out.count(line + '\n') != 1:
            raise SystemExit(f'home-siglip.mjs: matcher line for {key} not unique')
        indent = line[:len(line) - len(line.lstrip())]
        out = out.replace(line + '\n', line + '\n' + indent + "'" + new + "', // " + SIGLIP_MARK + '\n')
    return out, 'patched'


ID = r'[\w$]+'
# Footage-reuse ranking: (deps.embedAndRank||native)({query,extraQueries:[...x.slice(1),...y,z].filter(Boolean),
# negativeQueries:...,shots,deadlineTs:Date.now()+12e4}) -- the only SigLIP rank with a fixed deadline since 2026.12.08.
SHOT_RE = re.compile(r'\(\)=>\(' + ID + r'\.embedAndRank\|\|' + ID + r'\)\(\{query:' + ID + r',extraQueries:\[\.\.\.' + ID
                     + r'\.slice\(1\),\.\.\.' + ID + r',' + ID + r'\]\.filter\(Boolean\),negativeQueries:[^{}]{0,80}?,shots:' + ID
                     + r',deadlineTs:Date\.now\(\)\+(12e4|24e4)\}\)')
# Thumbnail hint of bundles up to 2026.11.27: fixed 30 s. 2026.12.08 bounds it by VF_THUMBNAIL_HINT_CEILING_MS
# (default 30 s) while the candidate pick waits for its LLM slot and cancels it through a signal; nothing to patch.
THUMB_RE = re.compile(r'\(\)=>\(' + ID + r'\.embedAndRank\|\|' + ID + r'\)\(\{query:' + ID + r'\[0\]\|\|' + ID + r',extraQueries:\[\.\.\.' + ID
                      + r'\.slice\(1\),' + ID + r'\]\.filter\(Boolean\),negativeQueries:[^{}]{0,80}?,shots:' + ID + r'\.map\(' + ID
                      + r'=>\(\{shot_id:' + ID + r'\.index,start_sec:0,end_sec:0,duration_sec:0,thumbnail_url:' + ID
                      + r'\.thumbnailUrl\}\)\),deadlineTs:Date\.now\(\)\+(3e4|9e4)\}\)')
NEW_DEADLINE = {'12e4': '24e4', '3e4': '9e4'}


def _js_listed(siglip_text, body):
    """True when home-siglip.mjs lists the callback body as a string literal (either quote style)."""
    import json
    return json.dumps(body, ensure_ascii=False) in siglip_text or ("'" + body + "'") in siglip_text


def patch_bundle(text, siglip_text):
    """Raise the fixed SigLIP rank deadlines of the bundle; every resulting callback must be known to home-siglip.mjs
    (isHomeSiglipEmbedCallback matches exact source text), otherwise the Home GPU would silently lose these ranks."""
    state = []
    for key, rx, required in (('shot', SHOT_RE, True), ('thumb', THUMB_RE, False)):
        found = list(rx.finditer(text))
        if not found and not required:
            state.append('native-ceiling')
            continue
        if len(found) != 1:
            raise SystemExit(f'bundle: {key} rank callback found {len(found)} times, expected 1')
        m = found[0]
        old = m.group(0)
        if m.group(1) in NEW_DEADLINE:
            new = old[:m.start(1) - m.start()] + NEW_DEADLINE[m.group(1)] + old[m.end(1) - m.start():]
            text = text[:m.start()] + new + text[m.end():]
            state.append('patched')
        else:
            new = old
            state.append('already')
        if not _js_listed(siglip_text, new):
            raise SystemExit(f'home-siglip.mjs does not list the {key} rank callback of this bundle: {new[:120]}')
    return text, '/'.join(state)


def patch_motion(text):
    if MOTION_MARK in text:
        return text, 'already'
    if text.count(MOTION_OLD) != 1 or text.count(MOTION_USE_OLD) != 1:
        raise SystemExit(f'home-motion-dispatch.cjs: anchors found {text.count(MOTION_OLD)} / {text.count(MOTION_USE_OLD)} times')
    return text.replace(MOTION_OLD, MOTION_NEW).replace(MOTION_USE_OLD, MOTION_USE_NEW), 'patched'


def patch_motion_test(text):
    if MOTION_MARK in text:
        return text, 'already'
    edits = [("assert.equal(wrapped({resourceKey:'motionHome'}).mb,1024);", "assert.equal(wrapped({resourceKey:'motionHome'}).mb,256); // " + MOTION_MARK),
             ("assert.deepEqual(seenEstimates,[1024,3000]);", "assert.deepEqual(seenEstimates,[256,3000]);")]
    for old, new in edits:
        if text.count(old) != 1:
            raise SystemExit(f'motion test: anchor {old[:40]!r} found {text.count(old)} times')
        text = text.replace(old, new)
    return text, 'patched'


def rw(path, fn, *extra):
    p = Path(path); raw = p.read_bytes(); text = raw.decode('utf-8')
    out, state = fn(text, *extra)
    if out != text:
        p.write_bytes(out.encode('utf-8'))
    print(path, state)


if __name__ == '__main__':
    mode, args = sys.argv[1], sys.argv[2:]
    if mode == 'bundle':
        rw(args[0], patch_bundle, Path(args[1]).read_text(encoding='utf-8'))
    elif mode == 'siglip':
        for a in args: rw(a, patch_siglip)
    elif mode == 'motion':
        for a in args: rw(a, patch_motion)
    elif mode == 'motion-test':
        for a in args: rw(a, patch_motion_test)
    else:
        raise SystemExit('unknown mode')
