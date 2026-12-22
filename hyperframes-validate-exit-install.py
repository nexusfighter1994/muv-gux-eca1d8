"""`hyperframes validate` ends when the page does not load (2026-12-22, night round).
Upstream closes the browser only after a good check. When page.goto gave up (10 s, easily reached on the full server) the command
printed its error but its browser stayed open, so the process never ended: the app waited up to 20 minutes per animation with a
render place taken (seen 22.12.: 6 at once, 400-1200 s old, 1-2 s of CPU). Now the browser is closed in every case, and the page
gets 60 s instead of 10 s to load. usage: python hyperframes-validate-exit-install.py [cli.js] [--undo]"""
import sys
from pathlib import Path

CLI = '/app/node_modules/hyperframes/dist/cli.js'
MARK = 'vf-custom:hyperframes-validate-exit-v1'
HEAD, TAIL = 'async function validateInBrowser(', '\nfunction printContrastFailures('
SWAPS = [
    ('    const chromeBrowser = await puppeteer.default.launch({\n', '    const chromeBrowser = vfBrowser = await puppeteer.default.launch({\n'),
    ('  let contrast;\n', '  let contrast;\n  let vfBrowser; /* ' + MARK + ' */\n'),
    ('  } finally {\n    await server.close();\n    localized.cleanup();\n  }\n  return { errors, warnings, contrast };\n',
     '  } finally {\n    if (vfBrowser) {\n      await Promise.race([vfBrowser.close().catch(() => {}), new Promise((r2) => setTimeout(r2, 5e3).unref())]);\n'
     '      try { vfBrowser.process()?.kill("SIGKILL"); } catch {}\n    }\n    await server.close();\n    localized.cleanup();\n  }\n  return { errors, warnings, contrast };\n'),
]
FLOOR = ('    NAV_TIMEOUT_FLOOR_MS = 1e4;\n    validate_default = ', '    NAV_TIMEOUT_FLOOR_MS = 6e4;\n    validate_default = ')


def patch(text, undo=False):
    if (MARK in text) != undo:
        return text
    if text.count(HEAD) != 1 or text.count(TAIL) != 1:
        raise RuntimeError('hyperframes validate changed')
    a, b = text.index(HEAD), text.index(TAIL)
    body, rest = text[a:b], text[b:]
    for old, new in SWAPS:
        old, new = (new, old) if undo else (old, new)
        if body.count(old) != 1:
            raise RuntimeError('hyperframes validate changed: ' + old[:60])
        body = body.replace(old, new)
    old, new = FLOOR[::-1] if undo else FLOOR
    if rest.count(old) != 1:
        raise RuntimeError('hyperframes validate time limit changed')
    return text[:a] + body + rest.replace(old, new)


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--undo']
    path = Path(args[0] if args else CLI)
    old = path.read_text(encoding='utf-8'); new = patch(old, '--undo' in sys.argv)
    if new != old:
        temp = path.with_name(path.name + '.next'); temp.write_text(new, encoding='utf-8'); temp.chmod(path.stat().st_mode); temp.replace(path)
    print('changed' if new != old else 'unchanged')
