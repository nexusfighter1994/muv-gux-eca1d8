#!/usr/bin/env python3
"""leftover_scan.py STOCK.mjs PATCHED.mjs -- find identifiers in OUR inserted code that the bundle does not define.

The patched bundle is the stock bundle plus our hooks. Both are split into statements at ';'. Every statement of the
patched file that the stock file does not contain is ours (or a stock statement we changed). In those statements each
identifier that is not a property name, not declared inside the statement itself and not declared anywhere at module
level in the patched bundle is reported: that is a name our hook expects from the bundle but the bundle does not have
(for example a name of the previous release that a rename missed)."""
import collections, re, sys

stock = open(sys.argv[1], encoding='utf-8', errors='replace').read()
patched = open(sys.argv[2], encoding='utf-8', errors='replace').read()
W = r'[A-Za-z_$][A-Za-z0-9_$]*'
stock_parts = collections.Counter(stock.split(';'))
ours = []
for part in patched.split(';'):
    if stock_parts.get(part, 0) > 0:
        stock_parts[part] -= 1
    else:
        ours.append(part)
print('statements: patched %d, ours/changed %d, chars %d' % (patched.count(';') + 1, len(ours), sum(map(len, ours))))

# every name the patched bundle declares somewhere (function, class, let/const/var lists, parameters, imports)
declared = set(re.findall(r'(?:function\*?|class)\s+(' + W + ')', patched))
for m in re.finditer(r'(?:\b(?:let|const|var)\s+)((?:[^;(){}=]|=(?!>))*)', patched):
    for name in re.findall(r'(?:^|,)\s*(' + W + r')\s*(?==|,|$)', m.group(1)):
        declared.add(name)
declared |= set(re.findall(r'(?:^|[,{(;])\s*(' + W + r')\s*=(?![=>])', patched))          # assignments at any level
declared |= set(re.findall(r'import\s*\*\s*as\s+(' + W + ')', patched))
declared |= set(re.findall(r'\bas\s+(' + W + r')\s*[,}]', patched))
declared |= set(re.findall(r'import\s+(' + W + r')\s+from', patched))
declared |= set(re.findall(r'import\s*\{([^}]*)\}', patched) and [n.strip().split(' as ')[-1].strip() for blk in re.findall(r'import\s*\{([^}]*)\}', patched) for n in blk.split(',') if n.strip()])
GLOBALS = set('''globalThis process console Buffer JSON Math Object Array String Number Boolean Date Error TypeError RangeError
Promise Map Set WeakMap WeakSet Symbol RegExp Infinity NaN undefined null true false this arguments require module exports
setTimeout setInterval clearTimeout clearInterval setImmediate queueMicrotask AbortController AbortSignal URL URLSearchParams
fetch WebSocket Reflect Proxy parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent structuredClone
performance Intl TextDecoder TextEncoder Uint8Array Int32Array Float64Array ArrayBuffer BigInt atob btoa import
new let const var for if in of do try else case void async await return function typeof delete throw catch class
break while yield super with switch default continue finally instanceof static get set from as debugger'''.split())
STRINGS = re.compile(r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'')
report = collections.Counter()
where = {}
for part in ours:
    code = STRINGS.sub('""', part)
    code = re.sub(r'/\*.*?\*/', '', code, flags=re.S)
    local = set(re.findall(r'(?:function\*?)\s+(' + W + ')', code))
    for m in re.finditer(r'\b(?:let|const|var)\s+((?:[^;(){}=]|=(?!>))*)', code):
        local |= set(re.findall(r'(?:^|,)\s*(' + W + r')\s*(?==|,|$)', m.group(1)))
    local |= set(re.findall(r'[({,]\s*(' + W + r')\s*(?=[,)=}])', code))           # parameters / destructuring
    local |= set(re.findall(r'(' + W + r')\s*=>', code))                           # single arrow parameter
    local |= set(re.findall(r'catch\s*\(\s*(' + W + ')', code))
    local |= set(re.findall(r'(' + W + r')\s*:', code))                            # object keys / labels (over-approximation)
    for m in re.finditer(r'(?<![A-Za-z0-9_$.])(' + W + r')(?![A-Za-z0-9_$])', code):
        name = m.group(1)
        if name in GLOBALS or name in local or name in declared:
            continue
        if code[max(0, m.start() - 1):m.start()] == '.' and code[max(0, m.start() - 3):m.start()] != '...':
            continue
        report[name] += 1
        where.setdefault(name, part[max(0, m.start() - 90):m.start() + 60].replace('\n', ' '))
print('undeclared names used by our statements:', len(report))
for name, n in report.most_common(60):
    print('  %-14s %3d  %s' % (name, n, where[name][:150]))
