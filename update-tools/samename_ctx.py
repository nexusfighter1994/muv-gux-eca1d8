#!/usr/bin/env python3
"""samename_ctx.py NEW_STOCK NEW_PATCHED OLD_STOCK name [name...] -- where OUR inserted code references a bundle name
(not as an object key, not as a property) and what that name is in the new stock bundle."""
import collections, re, sys

W = r'[A-Za-z_$][A-Za-z0-9_$]*'
ns, np_, os_ = [open(p, encoding='utf-8', errors='replace').read() for p in sys.argv[1:4]]
parts = collections.Counter(ns.split(';'))
ours = []
for p in np_.split(';'):
    if parts.get(p, 0) > 0:
        parts[p] -= 1
    else:
        ours.append(p)


def definition(text, name):
    e = re.escape(name)
    m = re.search(r'(?<![A-Za-z0-9_$.])(?:async )?function ' + e + r'\(', text) or re.search(r'(?<![A-Za-z0-9_$.])' + e + r'=(?![=>])', text)
    return text[m.start():m.start() + 100].replace('\n', ' ') if m else '-'


for name in sys.argv[4:]:
    e = re.escape(name)
    hits = []
    for part in ours:
        for m in re.finditer(r'(?<![A-Za-z0-9_$])' + e + r'(?![A-Za-z0-9_$])', part):
            before, after = part[max(0, m.start() - 3):m.start()], part[m.end():m.end() + 1]
            if before.endswith('.') and not before.endswith('...'):
                continue
            if after == ':' and before[-1:] in ('{', ','):
                continue
            hits.append(part[max(0, m.start() - 110):m.end() + 70].replace('\n', ' '))
    print('=== %s: %d reference(s) in our code | new stock: %s' % (name, len(hits), definition(ns, name)))
    print('      old stock: %s' % definition(os_, name))
    for h in hits[:3]:
        print('    ', h[:200])
