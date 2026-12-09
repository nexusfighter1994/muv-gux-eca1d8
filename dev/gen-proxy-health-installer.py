#!/usr/bin/env python3
"""Dev-time generator: turns the tested proxy-health files into anchored edits (old text -> new text) and
writes search-proxy-health-install.py, the installer the image build runs.

  gen-proxy-health-installer.py <orig dir> <new dir> <out file>
orig/new dir hold: services/task_runner.py, services/proxy_pool.py, database.py
Each edit carries just enough unchanged lines before and after it to occur exactly once in the original.
"""
import difflib
import sys
from pathlib import Path

FILES = ["services/proxy_pool.py", "database.py", "services/task_runner.py"]
MIN_CONTEXT = 2


def hunks(old_text, new_text):
    a, b = old_text.splitlines(keepends=True), new_text.splitlines(keepends=True)
    ops = [op for op in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes() if op[0] != "equal"]
    out = []
    for _, i1, i2, j1, j2 in ops:
        before = after = MIN_CONTEXT
        while True:
            lo, hi = max(0, i1 - before), min(len(a), i2 + after)
            old = "".join(a[lo:hi])
            if old_text.count(old) == 1 or (lo == 0 and hi == len(a)):
                break
            if lo > 0:
                before += 1
            if hi < len(a):
                after += 1
        out.append([lo, hi, max(0, j1 - (i1 - lo)), min(len(b), j2 + (hi - i2))])
    # Edits whose surroundings touch or overlap become one edit.
    merged = []
    for lo, hi, jlo, jhi in out:
        if merged and lo <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], hi)
            merged[-1][3] = max(merged[-1][3], jhi)
        else:
            merged.append([lo, hi, jlo, jhi])
    pairs = []
    for lo, hi, jlo, jhi in merged:
        old, new = "".join(a[lo:hi]), "".join(b[jlo:jhi])
        assert old_text.count(old) == 1, "anchor not unique"
        assert old != new
        pairs.append((old, new))
    # Applying the pairs in order must give exactly the new text.
    text = old_text
    for old, new in pairs:
        assert text.count(old) == 1, "anchor lost while applying"
        text = text.replace(old, new, 1)
    assert text == new_text, "edits do not reproduce the tested file"
    return pairs


def main():
    orig, new, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    edits = {}
    for rel in FILES:
        edits[rel] = hunks((orig / rel).read_text(encoding="utf-8"), (new / rel).read_text(encoding="utf-8"))
        print(rel, len(edits[rel]), "edits")
    body = Path(__file__).with_name("search-proxy-health-install.template.py").read_text(encoding="utf-8")
    lines = ["EDITS = {"]
    for rel in FILES:
        lines.append(f"    {rel!r}: [")
        for old, new in edits[rel]:
            lines.append("        (")
            lines.append(f"            {old!r},")
            lines.append(f"            {new!r},")
            lines.append("        ),")
        lines.append("    ],")
    lines.append("}")
    out.write_text(body.replace("EDITS = {}  # filled in by gen-proxy-health-installer.py", "\n".join(lines)), encoding="utf-8", newline="\n")
    print("written", out)


if __name__ == "__main__":
    main()
