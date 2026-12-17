"""vf-custom:proxy-probe-v1 (2026-12-17) - probe limiter for the search app's proxy pool, as anchored edits.

Owner 2026-12-17 ("Ja dann fixe das bild! Immer fixen du!"): from 11:55Z to ~12:15Z the image search delivered
no image at all (12:08Z: 45 failed, 0 with images in 10 min; 16.12. 12:04Z the same). Cause: proxy-health-v1
pauses a proxy with a long failure streak for 6 h. About 300 dead proxies got that pause at the same moment, so
it also ended at the same moment; the pool hands out the least-used proxy first and dead proxies have the
fewest uses, so every task spent its 4 tries on dead proxies until each of them had failed once more.

What the edits do (app/services/proxy_pool.py, on top of proxy-health-v1):
- a proxy with 3 or more failures in a row is on probation once its pause is over;
- a proxy on probation goes out instead of a healthy one at most once per 15 s for the whole pool
  (env SEARCH_PROXY_PROBE_SPACING_SECONDS), or when no healthy proxy is free (so a pool that is all dead still
  gets tried at full speed); among them the one with the shortest failure streak goes first;
- one success ends the probation (unchanged: mark_success clears the streak).

Each edit is an exact piece of the proxy-health-v1 file; it must occur exactly once. A file that already carries
the marker is left alone; a file without proxy-health-v1 stops the build. Tests: tests/test_search_proxy_probe.py
(+ the proxy-health tests), run through search-proxy-probe/run-tests.sh. The tested file is
search-proxy-probe/proxy_pool.py = this installer applied to search-proxy-health/proxy_pool.py.

Runs in the image build right after search-proxy-health-install.py (apply.py), or by hand in the container:
  python3 search-proxy-probe-install.py [app dir]     (default /app/engines/search/app)
Active after the next start of the search app (search-app-restart.sh). Back: copy
services/proxy_pool.py.before-proxy-probe-20261217 over services/proxy_pool.py and restart the search app.
"""
import ast
from pathlib import Path
import sys

MARKER = 'vf-custom:proxy-probe-v1'
NEEDS = 'vf-custom:proxy-health-v1'
FILE = 'services/proxy_pool.py'
BACKUP_SUFFIX = '.before-proxy-probe-20261217'

EDITS = [
    (
        'LONG_STREAK_MAX_COOLDOWN_SECONDS = max(0, int(os.getenv("SEARCH_PROXY_LONG_COOLDOWN_SECONDS", "21600")))\n',
        'LONG_STREAK_MAX_COOLDOWN_SECONDS = max(0, int(os.getenv("SEARCH_PROXY_LONG_COOLDOWN_SECONDS", "21600")))\n'
        '# vf-custom:proxy-probe-v1 - see ProxyPool.acquire. A proxy with PROBATION_STREAK failures in a row whose\n'
        '# pause is over goes out only as a probe: at most one probe per PROBE_SPACING_SECONDS for the whole pool,\n'
        '# or when no healthy proxy is free.\n'
        'PROBATION_STREAK = 3\n'
        'PROBE_SPACING_SECONDS = max(0.0, float(os.getenv("SEARCH_PROXY_PROBE_SPACING_SECONDS", "15")))\n',
    ),
    (
        '        reuse_spacing_seconds: float = 0.0,\n'
        '        clock: Callable[[], float] = time.monotonic,\n'
        '    ) -> None:\n',
        '        reuse_spacing_seconds: float = 0.0,\n'
        '        clock: Callable[[], float] = time.monotonic,\n'
        '        probe_spacing_seconds: float | None = None,\n'
        '    ) -> None:\n',
    ),
    (
        '        # Only reuse spacing reads this clock, so tests can fake hand-out time.\n'
        '        self._clock = clock\n',
        '        # Only reuse spacing reads this clock, so tests can fake hand-out time.\n'
        '        self._clock = clock\n'
        '        # vf-custom:proxy-probe-v1 - spacing between two probes of proxies on probation (time.monotonic).\n'
        '        self._probe_spacing_seconds = (\n'
        '            PROBE_SPACING_SECONDS if probe_spacing_seconds is None else max(0.0, float(probe_spacing_seconds))\n'
        '        )\n'
        '        self._last_probe_at: float | None = None\n',
    ),
    (
        '                best: tuple[bool, int, int, int] | None = None\n'
        '                for offset in range(count):\n',
        '                best: tuple[bool, int, int, int] | None = None\n'
        '                # vf-custom:proxy-probe-v1 - entries on probation compete apart: shortest failure streak first.\n'
        '                probe: tuple[int, bool, int, int, int] | None = None\n'
        '                for offset in range(count):\n',
    ),
    (
        '                        offset,\n'
        '                        index,\n'
        '                    )\n'
        '                    if best is None or candidate < best:\n'
        '                        best = candidate\n'
        '                if best is not None:\n',
        '                        offset,\n'
        '                        index,\n'
        '                    )\n'
        '                    if self._on_probation(lease_id):\n'
        '                        probe_candidate = (self._failure_counts.get(lease_id, 0), *candidate)\n'
        '                        if probe is None or probe_candidate < probe:\n'
        '                            probe = probe_candidate\n'
        '                        continue\n'
        '                    if best is None or candidate < best:\n'
        '                        best = candidate\n'
        '                # vf-custom:proxy-probe-v1 - a proxy on probation goes out instead of a healthy one at most\n'
        '                # once per probe spacing, or when no healthy one is free. 2026-12-17 ~11:55Z the 6 h pause of\n'
        '                # ~300 dead proxies ended at the same moment; with the fewest uses they were handed out first\n'
        '                # and every image task spent its tries on dead proxies for 20 minutes (no image at all).\n'
        '                if probe is not None and (best is None or self._probe_due(now)):\n'
        '                    best = probe[1:]\n'
        '                    self._last_probe_at = now\n'
        '                if best is not None:\n',
    ),
    (
        '    def failure_count(self, lease_id: str) -> int:\n'
        '        return self._failure_counts.get(lease_id, 0)\n',
        '    def failure_count(self, lease_id: str) -> int:\n'
        '        return self._failure_counts.get(lease_id, 0)\n'
        '\n'
        '    def _on_probation(self, lease_id: str) -> bool:\n'
        '        # vf-custom:proxy-probe-v1 - rotating gateways and the direct entry are never on probation.\n'
        '        entry = self._entries[lease_id]\n'
        '        if entry.url is None or entry.is_rotating_gateway:\n'
        '            return False\n'
        '        return self._failure_counts.get(lease_id, 0) >= PROBATION_STREAK\n'
        '\n'
        '    def _probe_due(self, now: float) -> bool:\n'
        '        return self._last_probe_at is None or now - self._last_probe_at >= self._probe_spacing_seconds\n',
    ),
]


def patch(text):
    """Returns the patched text, or None when the marker is already there. Raises on a missing anchor."""
    if MARKER in text:
        return None
    if NEEDS not in text:
        raise SystemExit(f'[vf-custom] search.proxyProbe: {FILE} has no {NEEDS}; install proxy-health first')
    for old, new in EDITS:
        found = text.count(old)
        if found != 1:
            raise SystemExit(f'[vf-custom] search.proxyProbe: anchor found {found}x in {FILE}: {old.splitlines()[0].strip()[:80]}')
        text = text.replace(old, new)
    ast.parse(text)
    return text


def install(app_dir='/app/engines/search/app'):
    path = Path(app_dir) / FILE
    original = path.read_text(encoding='utf-8')
    patched = patch(original)
    if patched is None:
        return 'already'
    backup = path.with_name(path.name + BACKUP_SUFFIX)
    if not backup.exists():
        backup.write_text(original, encoding='utf-8')
    path.write_text(patched, encoding='utf-8')
    return 'installed'


if __name__ == '__main__':
    print('[vf-custom] search.proxyProbe:', install(sys.argv[1] if len(sys.argv) > 1 else '/app/engines/search/app'))
