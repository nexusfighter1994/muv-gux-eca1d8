#!/usr/bin/env python3
"""samename_scan.py OLD_STOCK OLD_PATCHED NEW_STOCK NEW_PATCHED
Minified bundle names that OUR inserted code uses in BOTH releases. Upstream renames nearly everything per release, so a
name our hooks use unchanged is either a genuinely stable name or a rename that was missed (then it may now be
something else in the new bundle). For each such name: how it is defined in the old and in the new stock bundle."""
import collections, re, sys

W = r'[A-Za-z_$][A-Za-z0-9_$]*'
STR = re.compile(r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'|`(?:[^`\\]|\\.)*`')


def ours(stock, patched):
    parts = collections.Counter(stock.split(';'))
    out = []
    for p in patched.split(';'):
        if parts.get(p, 0) > 0:
            parts[p] -= 1
        else:
            out.append(p)
    return out


def names(statements):
    found = collections.Counter()
    for part in statements:
        code = re.sub(r'/\*.*?\*/', '', STR.sub('""', part), flags=re.S)
        for m in re.finditer(r'(?<![A-Za-z0-9_$])(' + W + r')(?![A-Za-z0-9_$])', code):
            before = code[max(0, m.start() - 3):m.start()]
            if before.endswith('.') and not before.endswith('...'):
                continue
            found[m.group(1)] += 1
    return found


def minified(n):
    return len(n) <= 4 and not re.fullmatch(r'[a-z]{1,2}', n) or (len(n) <= 6 and re.search(r'\d', n))


def definition(text, name):
    e = re.escape(name)
    m = re.search(r'(?<![A-Za-z0-9_$.])(?:async )?function ' + e + r'\(', text)
    if m:
        return text[m.start():m.start() + 110]
    m = re.search(r'(?<![A-Za-z0-9_$.])' + e + r'=(?![=>])', text)
    if m:
        return text[m.start():m.start() + 110]
    return None


os_, op, ns, np_ = [open(p, encoding='utf-8', errors='replace').read() for p in sys.argv[1:5]]
old_names, new_names = names(ours(os_, op)), names(ours(ns, np_))
KEY = set('new let var for if in of do try else case void this null true false async await return function typeof delete throw catch'.split())
both = sorted(n for n in new_names if n in old_names and minified(n) and n not in KEY)
print('minified names used by our code in both releases:', len(both))
for n in both:
    d_old, d_new = definition(os_, n), definition(ns, n)
    if d_old is None and d_new is None:
        continue                      # a local name of our own code
    same = d_old is not None and d_new is not None and re.sub(W, 'x', d_old) == re.sub(W, 'x', d_new)
    print('%-6s uses old %3d new %3d | %s' % (n, old_names[n], new_names[n], 'same shape' if same else 'DIFFERENT / missing'))
    if not same:
        print('        old:', (d_old or '-')[:105].replace('\n', ' '))
        print('        new:', (d_new or '-')[:105].replace('\n', ' '))
