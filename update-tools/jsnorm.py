#!/usr/bin/env python3
"""Compare minified JavaScript across upstream releases (added 2026-12-09 for the 2026.12.08.13 update).

The upstream bundle is minified again for every release, so the same function comes back with other identifier
names. These helpers make such code comparable:

  normalise(code)      every minified identifier becomes $0, $1, ... in order of first appearance; property names,
                       object keys, keywords, strings and longer real names stay as they are. Two functions that differ
                       only in minified names normalise to the same text.
  find(bundle, code)   all places in `bundle` where `code` occurs with consistently renamed identifiers
                       -> [(position, matched text, {old name: new name})]

Command line:
  jsnorm.py find NEW.mjs 'snippet' [...]     counterpart(s) of old snippets in a new bundle
  jsnorm.py findf NEW.mjs FILE               the same, one snippet per line of FILE (JSON strings allowed)
  jsnorm.py sha FILE                         sha256 of the normalised text of FILE

Installers use normalise() to pin a reviewed native function by a hash that survives renaming
(see key-regions-install.py). Template literals are split: their text is literal, the code in ${...} is code.
"""
import hashlib, json, re, sys

KEYWORDS = set('''new let var for if in of do try else case void this null true false async await return function
typeof delete throw catch class const break while yield super with NaN Map Set Math JSON Date Error Array Object
String Number Boolean Promise Symbol RegExp Infinity undefined Buffer process console globalThis'''.split())
BT, BSL, DQ, SQ = chr(96), chr(92), chr(34), chr(39)
IDENT_START = set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$')
IDENT_CHARS = IDENT_START | set('0123456789')
DIGITS = set('0123456789')
IDENT = re.compile('[A-Za-z_$][A-Za-z0-9_$]*$')
HAS_DIGIT = re.compile('[0-9]')
MIXED = re.compile('[a-z][A-Z]|[A-Z]{2}')
CAMEL = re.compile('[a-z]+[A-Z][a-z]+$')
WILD = '(?<![A-Za-z0-9_$.])(?P<%s>[A-Za-z_$][A-Za-z0-9_$]*)'
WILD_SPREAD = '(?<![A-Za-z0-9_$])(?P<%s>[A-Za-z_$][A-Za-z0-9_$]*)'


def minified(tok):
    if tok in KEYWORDS:
        return False
    if len(tok) <= 3:
        return True
    if len(tok) <= 5 and (HAS_DIGIT.search(tok) or MIXED.search(tok)) and not CAMEL.match(tok):
        return True
    return False


def code_token(s, i):
    """One token of plain code starting at s[i]; returns (text, end)."""
    c, n = s[i], len(s)
    if c == DQ or c == SQ:
        k = i + 1
        while k < n and s[k] != c:
            k += 2 if s[k] == BSL else 1
        return s[i:min(k + 1, n)], min(k + 1, n)
    if c in IDENT_START:
        k = i + 1
        while k < n and s[k] in IDENT_CHARS:
            k += 1
        return s[i:k], k
    if c in DIGITS:
        k = i + 1
        while k < n and (s[k] in IDENT_CHARS or s[k] == '.'):
            k += 1
        return s[i:k], k
    if c.isspace():
        k = i + 1
        while k < n and s[k].isspace():
            k += 1
        return s[i:k], k
    return c, i + 1


def lex_template(s, i, out):
    """s[i] is a backtick. Append (text, kind) tokens of the template literal; return the index behind it or -1."""
    local, buf, k, n = [(BT, 'code')], [], i + 1, len(s)
    while k < n:
        c = s[k]
        if c == BSL:
            buf.append(s[k:k + 2]); k += 2
            continue
        if c == BT:
            if buf:
                local.append((''.join(buf), 'tpl'))
            local.append((BT, 'code'))
            out.extend(local)
            return k + 1
        if c == '$' and s[k + 1:k + 2] == '{':
            if buf:
                local.append((''.join(buf), 'tpl')); buf = []
            local.append(('${', 'code'))
            depth, k, closed = 0, k + 2, False
            while k < n:
                if s[k] == BT:
                    k2 = lex_template(s, k, local)
                    if k2 < 0:
                        return -1
                    k = k2
                    continue
                t, k = code_token(s, k)
                if t == '{':
                    depth += 1
                elif t == '}':
                    if depth == 0:
                        local.append(('}', 'code')); closed = True
                        break
                    depth -= 1
                local.append((t, 'code'))
            if not closed:
                return -1
            continue
        buf.append(c); k += 1
    return -1


def lex(s):
    out, i, n = [], 0, len(s)
    while i < n:
        if s[i] == BT:
            j = lex_template(s, i, out)
            if j >= 0:
                i = j
                continue
            out.append((BT, 'code')); i += 1
            continue
        t, i = code_token(s, i)
        out.append((t, 'code'))
    return out


def tokens(snippet):
    """[(text, is_wild)]: is_wild marks a minified identifier that is neither a property name nor an object key."""
    out = []
    lexed = lex(snippet)
    toks = [t for t, _ in lexed]
    for i, (t, kind) in enumerate(lexed):
        wild = False
        if kind == 'code' and IDENT.match(t) and minified(t):
            before = [x for x in toks[max(0, i - 8):i] if not x.isspace()]
            prev = before[-1] if before else ''
            nxt = next((x for x in toks[i + 1:i + 6] if not x.isspace()), '')
            spread = before[-3:] == ['.', '.', '.']
            is_prop = (prev == '.' and not spread)
            is_key = nxt == ':' and prev in ('{', ',')
            wild = not is_prop and not is_key
        out.append((t, wild))
    return out


def to_regex(snippet):
    names, parts = {}, []
    toks = tokens(snippet)
    for i, (t, wild) in enumerate(toks):
        if wild:
            if t in names:
                parts.append('(?P=%s)' % names[t])
            else:
                names[t] = 'n%d' % len(names)
                after_spread = [x for x, _ in toks[max(0, i - 3):i]] == ['.', '.', '.']
                parts.append((WILD_SPREAD if after_spread else WILD) % names[t])
        elif t.isspace():
            parts.append('[ ]*')
        else:
            parts.append(re.escape(t))
    return re.compile(''.join(parts)), names


def find(new, snippet, limit=5):
    rx, names = to_regex(snippet)
    hits = []
    for m in rx.finditer(new):
        hits.append((m.start(), m.group(0), {old: m.group(g) for old, g in names.items()}))
        if len(hits) >= limit:
            break
    return hits


def normalise(code):
    names, out = {}, []
    for t, wild in tokens(code):
        if wild:
            out.append(names.setdefault(t, '$%d' % len(names)))
        else:
            out.append(t)
    return ''.join(out)


def normalised_sha(code, length=16):
    return hashlib.sha256(normalise(code).encode('utf-8')).hexdigest()[:length]


def function_text(text, start):
    """Source of the function whose declaration starts at text[start] (parameter list may hold braces)."""
    k = text.index('(', start)
    depth = 0
    while True:
        c = text[k]
        if c == '(':
            depth += 1
        elif c == ')':
            depth -= 1
            if depth == 0:
                break
        k += 1
    e = text.index('{', k)
    depth = 0
    n = len(text)
    while e < n:
        c = text[e]
        if c == DQ or c == SQ:
            _, e = code_token(text, e)
            continue
        if c == BT:
            scratch = []
            j = lex_template(text, e, scratch)
            if j >= 0:
                e = j
                continue
        if c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0:
                return text[start:e + 1]
        e += 1
    raise ValueError('unbalanced function body')


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ''
    if mode in ('find', 'findf'):
        new = open(sys.argv[2], encoding='utf-8', errors='replace').read()
        snippets = sys.argv[3:]
        if mode == 'findf':
            snippets = []
            for line in open(sys.argv[3], encoding='utf-8'):
                line = line.rstrip(chr(10)).rstrip(chr(13))
                if not line.strip():
                    continue
                try:
                    snippets.append(json.loads(line) if line.lstrip().startswith(DQ) else line)
                except Exception:
                    snippets.append(line)
        for s in snippets:
            hits = find(new, s)
            status = 'UNIQUE' if len(hits) == 1 else ('MISSING' if not hits else 'AMBIGUOUS x%d%s' % (len(hits), '+' if len(hits) >= 5 else ''))
            print(status, '|', s[:110].replace(chr(10), ' '))
            for pos, text, mp in hits[:3]:
                print('   @%d %s%s' % (pos, 'SAME ' if text == s else '', json.dumps(text)[:1500]))
                ren = {k: v for k, v in mp.items() if k != v}
                if ren:
                    print('      renames: %s' % json.dumps(ren)[:600])
    elif mode == 'sha':
        print(normalised_sha(open(sys.argv[2], encoding='utf-8', errors='replace').read(), 64))
    else:
        print(__doc__)


if __name__ == '__main__':
    main()
