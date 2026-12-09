"""vf-custom:proxy-health-v1 (2026-11-30) - proxy health for the embedded search engine, as anchored edits.

Owner 2026-11-30: "Hat die search engine nicht sowas wie clipvault mit bad healthy ... würde für search
engine auch benötigt." That morning 331 of 333 image tasks ran through dead proxies and the search
delivered no image for an hour: the pool hands out the least-used proxy first, dead ones have the lowest
use counts, one task downloads everything through one proxy, and the pauses after a failure lived in
memory only.

What the edits do (app/services/proxy_pool.py, app/database.py, app/services/task_runner.py):
- a proxy starts with the failure streak the database remembers and sits out the matching pause
  (180 s doubling to 30 min, past 5 failures in a row up to 6 h);
- a proxy that answers none of the first 8+ downloads of a task (or at most 1 in 10 of 16+) is marked
  failed and the task goes on with another proxy, at most 3 swaps;
- SearXNG only gets proxies with fewer than 3 failures in a row;
- the waiting tasks are put back in the background at start, so the HTTP server answers at once.

Each edit is an exact piece of the stock file with a few unchanged lines around it; it must occur exactly
once. A file that already carries the marker is left alone. Anything else stops the build: the edit then
has to be carried over by hand (tests: tests/test_search_proxy_health.py, run through
search-proxy-health/run-tests.sh).

Runs in the image build after python-memory-install.py and search-db-lock-install.py (apply.py), or by
hand:  python3 search-proxy-health-install.py [app dir]     (default /app/engines/search/app)
The EDITS table is generated from the tested files by gen-proxy-health-installer.py; do not edit it by hand.
"""
import ast
from pathlib import Path
import sys

MARKER = 'vf-custom:proxy-health-v1'
REQUIRED = {
    'services/proxy_pool.py': ('class DeadProxyError', 'def healthy_proxy_urls', 'def is_unanswered_download', 'def _standard_failure_cooldown'),
    'database.py': ('AS failures',),
    'services/task_runner.py': ('DEAD_PROXY_MIN_UNANSWERED', 'async def _recover_tasks', 'async def _run_with_one_lease', 'healthy_proxy_urls(pool_rows'),
}

EDITS = {}  # filled in by gen-proxy-health-installer.py


def patch(rel, source):
    """The patched text of one file; the same text when the patch is already in."""
    if MARKER in source:
        missing = [name for name in REQUIRED[rel] if name not in source]
        if missing:
            raise RuntimeError(f'search proxy health: {rel} carries the marker but lacks {missing}')
        return source
    text = source
    for number, (old, new) in enumerate(EDITS[rel], 1):
        found = text.count(old)
        if found != 1:
            raise RuntimeError(f'search proxy health: edit {number} of {len(EDITS[rel])} for {rel} fits {found} places '
                               f'(the stock file changed; carry the edit over by hand): {old.strip().splitlines()[0][:80]!r}')
        text = text.replace(old, new, 1)
    ast.parse(text)
    missing = [name for name in REQUIRED[rel] if name not in text]
    if MARKER not in text or missing:
        raise RuntimeError(f'search proxy health: {rel} is incomplete after patching ({missing})')
    return text


def install(root=Path('/app/engines/search/app')):
    root = Path(root)
    done = {}
    # Patch all three in memory first: either all files change or none.
    for rel in EDITS:
        path = root / rel
        source = path.read_text(encoding='utf-8')
        done[rel] = (path, source, patch(rel, source))
    changed = []
    for rel, (path, source, text) in done.items():
        if text != source:
            path.write_text(text, encoding='utf-8', newline='')
            changed.append(rel)
    return changed


if __name__ == '__main__':
    changed = install(sys.argv[1] if len(sys.argv) > 1 else '/app/engines/search/app')
    print('[vf-custom] search.proxyHealth: ok', '(changed: ' + ', '.join(changed) + ')' if changed else '(already installed)')
