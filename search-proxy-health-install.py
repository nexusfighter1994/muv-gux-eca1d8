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

EDITS = {
    'services/proxy_pool.py': [
        (
            'from dataclasses import dataclass\nimport logging\nimport time\nfrom collections.abc import Awaitable, Callable\n',
            'from dataclasses import dataclass\nimport logging\nimport os\nimport time\nfrom collections.abc import Awaitable, Callable\n',
        ),
        (
            'STICKY_GATEWAY_KIND = "sticky_gateway"\nDEFAULT_PROXY_KIND = STANDARD_KIND\n\n_TRANSIENT_ERROR_MARKERS = (\n',
            'STICKY_GATEWAY_KIND = "sticky_gateway"\nDEFAULT_PROXY_KIND = STANDARD_KIND\n# vf-custom:proxy-health-v1 - see ProxyPool._standard_failure_cooldown.\nLONG_STREAK = 5\nLONG_STREAK_MAX_COOLDOWN_SECONDS = max(0, int(os.getenv("SEARCH_PROXY_LONG_COOLDOWN_SECONDS", "21600")))\n\n_TRANSIENT_ERROR_MARKERS = (\n',
        ),
        (
            '\n\n@dataclass(slots=True, frozen=True)\nclass ProxyPoolEntry:\n',
            '\n\nclass DeadProxyError(RuntimeError):\n    """vf-custom:proxy-health-v1. Raised while a task downloads through a\n    proxy that answered none of its first requests: the proxy is treated as\n    dead, the lease is marked failed and the task goes on with another one\n    (TaskManager._run_leased_processor) instead of sending hundreds of\n    downloads into the same timeout."""\n\n\n@dataclass(slots=True, frozen=True)\nclass ProxyPoolEntry:\n',
        ),
        (
            "    # Seeds the pool's usage counter so a restart does not forget history.\n    uses: int = 0\n\n\n",
            "    # Seeds the pool's usage counter so a restart does not forget history.\n    uses: int = 0\n    # vf-custom:proxy-health-v1 - failures in a row as stored in the DB. Seeds\n    # the failure cooldown, so a restart does not hand out the proxies that\n    # were known dead first (they have the lowest use counts).\n    failures: int = 0\n\n\n",
        ),
        (
            '                cooldown = self._gateway_failure_cooldown_seconds\n            else:\n                cooldown = min(\n                    self._max_failure_cooldown_seconds,\n                    self._failure_cooldown_seconds * (2 ** (failure_count - 1)),\n                )\n            self._cooldown_until[lease.id] = time.monotonic() + cooldown\n            self._condition.notify_all()\n\n    async def runtime_snapshot(self) -> dict[str, dict[str, object]]:\n',
            '                cooldown = self._gateway_failure_cooldown_seconds\n            else:\n                cooldown = self._standard_failure_cooldown(failure_count)\n            self._cooldown_until[lease.id] = time.monotonic() + cooldown\n            self._condition.notify_all()\n\n    def _standard_failure_cooldown(self, failure_count: int) -> float:\n        # Doubles per failure in a row, up to the maximum. The exponent is\n        # capped so a long failure history cannot overflow into a huge int.\n        count = max(int(failure_count), 1)\n        cooldown = min(\n            self._max_failure_cooldown_seconds,\n            self._failure_cooldown_seconds * (2 ** min(count - 1, 16)),\n        )\n        # vf-custom:proxy-health-v1 - past LONG_STREAK failures in a row the\n        # pause keeps doubling up to LONG_STREAK_MAX_COOLDOWN_SECONDS. On\n        # 2026-11-30 the pool had 271 proxies that had never worked once; at\n        # the 30 minute maximum each of them still cost one task a wasted\n        # round of downloads twice an hour.\n        if count > LONG_STREAK:\n            longer = self._max_failure_cooldown_seconds * (2 ** min(count - LONG_STREAK, 8))\n            cooldown = max(cooldown, min(LONG_STREAK_MAX_COOLDOWN_SECONDS, longer))\n        return cooldown\n\n    async def runtime_snapshot(self) -> dict[str, dict[str, object]]:\n',
        ),
        (
            '            # in-memory count when a refresh brings older numbers.\n            self._uses[lease_id] = max(self._uses.get(lease_id, 0), entry.uses)\n\n        removed_ids = set(self._entries) - set(next_entries)\n',
            '            # in-memory count when a refresh brings older numbers.\n            self._uses[lease_id] = max(self._uses.get(lease_id, 0), entry.uses)\n            # vf-custom:proxy-health-v1 - a proxy the pool has not judged\n            # itself yet starts with the failure streak the DB remembers and\n            # sits out the matching cooldown. What the pool learned while\n            # running (a success clears both dicts) always wins over the DB.\n            if (\n                entry.url is not None\n                and entry.failures > 0\n                and entry.kind != ROTATING_GATEWAY_KIND\n                and lease_id not in self._entries\n                and lease_id not in self._failure_counts\n            ):\n                self._failure_counts[lease_id] = entry.failures\n                self._cooldown_until[lease_id] = time.monotonic() + self._standard_failure_cooldown(entry.failures)\n\n        removed_ids = set(self._entries) - set(next_entries)\n',
        ),
        (
            '            if isinstance(item.url, str) and not item.url.strip():\n                continue\n            entries.append(ProxyPoolEntry(url=url, kind=item.kind or DEFAULT_PROXY_KIND, uses=item.uses))\n            continue\n        if isinstance(item, dict):\n',
            '            if isinstance(item.url, str) and not item.url.strip():\n                continue\n            entries.append(\n                ProxyPoolEntry(url=url, kind=item.kind or DEFAULT_PROXY_KIND, uses=item.uses, failures=item.failures)\n            )\n            continue\n        if isinstance(item, dict):\n',
        ),
        (
            '            if uses is None:\n                uses = (item.get("success_count") or 0) + (item.get("failure_count") or 0)\n            entries.append(ProxyPoolEntry(url=raw_url.strip(), kind=str(kind), uses=int(uses or 0)))\n            continue\n        if isinstance(item, str) and item.strip():\n',
            '            if uses is None:\n                uses = (item.get("success_count") or 0) + (item.get("failure_count") or 0)\n            failures = item.get("failures")\n            if failures is None:\n                failures = item.get("consecutive_failures")\n            entries.append(\n                ProxyPoolEntry(url=raw_url.strip(), kind=str(kind), uses=int(uses or 0), failures=max(0, int(failures or 0)))\n            )\n            continue\n        if isinstance(item, str) and item.strip():\n',
        ),
        (
            '        return [ProxyPoolEntry(url=None, kind=DEFAULT_PROXY_KIND)]\n    return entries\n\n\n',
            '        return [ProxyPoolEntry(url=None, kind=DEFAULT_PROXY_KIND)]\n    return entries\n\n\ndef healthy_proxy_urls(rows: list[dict[str, Any]], *, max_failures: int = 3, minimum: int = 20) -> list[str]:\n    """vf-custom:proxy-health-v1. The proxy urls SearXNG should rotate\n    through: those with fewer than `max_failures` failures in a row. SearXNG\n    has no health tracking of its own, it takes the list as it is. If fewer\n    than `minimum` would be left, the judgement is not trusted and the whole\n    list is returned."""\n    urls = [row["url"] for row in rows if isinstance(row.get("url"), str) and row["url"]]\n    healthy = [\n        row["url"]\n        for row in rows\n        if isinstance(row.get("url"), str) and row["url"] and int(row.get("failures") or 0) < max(1, int(max_failures))\n    ]\n    return healthy if len(healthy) >= min(max(0, int(minimum)), len(urls)) and healthy else urls\n\n\ndef is_unanswered_download(result: object) -> bool:\n    """vf-custom:proxy-health-v1. True when one download through a proxy got\n    no answer from the far side at all: a timeout, a refused or dropped\n    connection, or the proxy itself answering with an error. An HTTP status\n    from the image host (403, 404 ...), a non-image body or an unreadable\n    picture all mean the proxy works."""\n    if not isinstance(result, BaseException):\n        return False\n    if isinstance(result, (asyncio.TimeoutError, TimeoutError, ConnectionError)):\n        return True\n    try:\n        import aiohttp\n\n        return isinstance(result, (aiohttp.ClientConnectionError, aiohttp.ClientHttpProxyError))\n    except Exception:\n        return False\n\n\n',
        ),
    ],
    'database.py': [
        (
            '                """\n                SELECT url, COALESCE(kind, \'standard\') AS kind,\n                       COALESCE(success_count, 0) + COALESCE(failure_count, 0) AS uses\n                FROM proxies\n                WHERE is_active = 1\n',
            '                """\n                SELECT url, COALESCE(kind, \'standard\') AS kind,\n                       COALESCE(success_count, 0) + COALESCE(failure_count, 0) AS uses,\n                       COALESCE(consecutive_failures, 0) AS failures\n                FROM proxies\n                WHERE is_active = 1\n',
        ),
        (
            '            rows = await cursor.fetchall()\n        return [\n            {"url": row["url"], "kind": _proxy_kind_or_default(row["kind"]), "uses": int(row["uses"] or 0)}\n            for row in rows\n        ]\n',
            '            rows = await cursor.fetchall()\n        return [\n            {\n                "url": row["url"],\n                "kind": _proxy_kind_or_default(row["kind"]),\n                "uses": int(row["uses"] or 0),\n                # vf-custom:proxy-health-v1 - failures in a row, for the pool\'s start-up cooldown\n                "failures": int(row["failures"] or 0),\n            }\n            for row in rows\n        ]\n',
        ),
    ],
    'services/task_runner.py': [
        (
            'from app.services.host_filter import HostBlocklist\nfrom app.services.proxy_pool import (\n    ProxyLease,\n    ProxyPool,\n',
            'from app.services.host_filter import HostBlocklist\nfrom app.services.proxy_pool import (\n    DeadProxyError,\n    ProxyLease,\n    ProxyPool,\n',
        ),
        (
            '    gateway_attempt_count,\n    gateway_backoff_seconds,\n    run_same_gateway_retries,\n)\n',
            '    gateway_attempt_count,\n    gateway_backoff_seconds,\n    healthy_proxy_urls,\n    is_unanswered_download,\n    run_same_gateway_retries,\n)\n',
        ),
        (
            '# (engines that ignore pageno repeat page 1; paging on just burns requests).\nMAX_CONSECUTIVE_EMPTY_PAGES = 2\nlogger = logging.getLogger(__name__)\n\n',
            '# (engines that ignore pageno repeat page 1; paging on just burns requests).\nMAX_CONSECUTIVE_EMPTY_PAGES = 2\n# vf-custom:proxy-health-v1 (2026-11-30, owner: the search engine needs "bad /\n# healthy" like ClipVault). One task downloads all its candidates through one\n# proxy. Through a dead proxy every download ran into the 15 s timeout, up to\n# 350 of them, so one task held a worker for about nine minutes and the 271\n# dead proxies of the pool blocked every worker.\n# A proxy that answered none of the first DEAD_PROXY_MIN_UNANSWERED downloads\n# counts as dead: the lease is marked failed and the task goes on with another\n# proxy, at most DEAD_PROXY_MAX_SWAPS times.\nDEAD_PROXY_MIN_UNANSWERED = max(1, int(os.getenv("SEARCH_DEAD_PROXY_MIN_UNANSWERED", "8")))\nDEAD_PROXY_MAX_SWAPS = max(0, int(os.getenv("SEARCH_DEAD_PROXY_MAX_SWAPS", "3")))\n# SearXNG only gets proxies with fewer failures in a row than this.\nSEARXNG_PROXY_MAX_FAILURES = max(1, int(os.getenv("SEARXNG_PROXY_MAX_FAILURES", "3")))\nlogger = logging.getLogger(__name__)\n\n',
        ),
        (
            '    collected_hashes: list[str] = field(default_factory=list)\n    seen_signatures: set[str] = field(default_factory=set)\n\n\n',
            '    collected_hashes: list[str] = field(default_factory=list)\n    seen_signatures: set[str] = field(default_factory=set)\n    # vf-custom:proxy-health-v1 - downloads of this lease that got an answer\n    # from the far side / got none at all (see is_unanswered_download).\n    via_proxy: bool = False\n    answered: int = 0\n    unanswered: int = 0\n\n\n',
        ),
        (
            '        await database.mark_task_processing(self._settings, task_id, lease.display)\n\n        state = _ImageCollection(target=int(task["requested_count"]))\n        seen_urls: set[str] = set()\n        page = 1\n',
            '        await database.mark_task_processing(self._settings, task_id, lease.display)\n\n        state = _ImageCollection(\n            target=int(task["requested_count"]),\n            via_proxy=lease.url is not None and not lease.is_rotating_gateway,\n        )\n        seen_urls: set[str] = set()\n        page = 1\n',
        ),
        (
            '            if await should_stop(task_id):\n                return False\n\n            for result in results:\n',
            '            if await should_stop(task_id):\n                return False\n\n            for result in results:\n                if is_unanswered_download(result):\n                    state.unanswered += 1\n                else:\n                    state.answered += 1\n            total = state.answered + state.unanswered\n            if (\n                state.via_proxy\n                and state.collected == 0\n                and state.unanswered >= DEAD_PROXY_MIN_UNANSWERED\n                and (\n                    state.answered == 0\n                    # Nearly dead: with twice the evidence, nine in ten unanswered.\n                    or (total >= 2 * DEAD_PROXY_MIN_UNANSWERED and state.unanswered * 10 >= total * 9)\n                )\n            ):\n                raise DeadProxyError(\n                    f"proxy answered {state.answered} of {total} downloads (timeouts or refused connections)"\n                )\n\n            for result in results:\n',
        ),
        (
            '        await self.refresh_proxy_pool()\n        recoverable = await database.list_recoverable_tasks(self.settings)\n        for task_id in recoverable:\n            task = await database.get_task(self.settings, task_id)\n            if task is None:\n                continue\n            if task["task_type"] == "image_search":\n                await storage.delete_task_files(self.settings, task_id)\n                await database.delete_task_images(self.settings, task_id)\n            else:\n                await database.delete_task_documents(self.settings, task_id)\n            await database.reset_task_for_requeue(self.settings, task_id)\n            self.queue.put_nowait(task_id)\n        await self._ensure_workers()\n\n    async def stop(self) -> None:\n        for worker in self.workers:\n            worker.cancel()\n',
            '        await self.refresh_proxy_pool()\n        recoverable = await database.list_recoverable_tasks(self.settings)\n        # vf-custom:proxy-health-v1 - putting the waiting tasks back takes about\n        # 0.6 s each (5 minutes for some 490 tasks on 2026-11-30), and the HTTP\n        # server does not answer before start() returns: every search of the\n        # running videos failed for that long. The list is read here, before\n        # the first request can arrive; the tasks go back in the background.\n        self._recovery = asyncio.create_task(self._recover_tasks(recoverable), name="task-recovery")\n        await self._ensure_workers()\n\n    async def _recover_tasks(self, recoverable: list[str]) -> None:\n        for task_id in recoverable:\n            try:\n                task = await database.get_task(self.settings, task_id)\n                if task is None or task["status"] not in ("queued", "processing"):\n                    # Deleted, cancelled or expired since the list was read.\n                    continue\n                if task["task_type"] == "image_search":\n                    await storage.delete_task_files(self.settings, task_id)\n                    await database.delete_task_images(self.settings, task_id)\n                else:\n                    await database.delete_task_documents(self.settings, task_id)\n                await database.reset_task_for_requeue(self.settings, task_id)\n                self.queue.put_nowait(task_id)\n            except asyncio.CancelledError:\n                raise\n            except Exception:\n                logger.exception("Could not put task %s back in the queue", task_id)\n\n    async def stop(self) -> None:\n        recovery = getattr(self, "_recovery", None)\n        if recovery is not None:\n            recovery.cancel()\n            await asyncio.gather(recovery, return_exceptions=True)\n            self._recovery = None\n        for worker in self.workers:\n            worker.cancel()\n',
        ),
        (
            '    async def refresh_proxy_pool(self) -> None:\n        pool_rows = await database.list_pool_proxies(self.settings)\n        entries = [ProxyPoolEntry(url=row["url"], kind=row["kind"], uses=row.get("uses", 0)) for row in pool_rows]\n        await self.proxy_pool.refresh(entries)\n        proxy_urls = [row["url"] for row in pool_rows]\n        # "Embedded" here just means SearXNG lives on loopback in this\n        # container -- whenever that\'s true we own its runtime proxy\n',
            '    async def refresh_proxy_pool(self) -> None:\n        pool_rows = await database.list_pool_proxies(self.settings)\n        entries = [\n            ProxyPoolEntry(url=row["url"], kind=row["kind"], uses=row.get("uses", 0), failures=int(row.get("failures") or 0))\n            for row in pool_rows\n        ]\n        await self.proxy_pool.refresh(entries)\n        # vf-custom:proxy-health-v1 - SearXNG rotates blindly through its list,\n        # so it only gets the proxies that are not on a failure streak.\n        proxy_urls = healthy_proxy_urls(pool_rows, max_failures=SEARXNG_PROXY_MAX_FAILURES)\n        if len(proxy_urls) != len(pool_rows):\n            logger.info("SearXNG gets %s of %s proxies (the rest is on a failure streak)", len(proxy_urls), len(pool_rows))\n        # "Embedded" here just means SearXNG lives on loopback in this\n        # container -- whenever that\'s true we own its runtime proxy\n',
        ),
        (
            '\n    async def _run_leased_processor(self, task_id: str, task_type: str, process) -> None:\n        lease = await self.proxy_pool.acquire()\n        attempts = gateway_attempt_count(lease, self.settings.proxy_gateway_max_retries)\n        try:\n            for attempt in range(1, attempts + 1):\n',
            '\n    async def _run_leased_processor(self, task_id: str, task_type: str, process) -> None:\n        # vf-custom:proxy-health-v1 - a lease whose proxy turns out dead is\n        # swapped for another one instead of failing (or stalling) the task.\n        for swap in range(DEAD_PROXY_MAX_SWAPS + 1):\n            dead = await self._run_with_one_lease(task_id, task_type, process)\n            if dead is None:\n                return\n            if swap >= DEAD_PROXY_MAX_SWAPS or await self._should_stop(task_id):\n                task = await database.get_task(self.settings, task_id)\n                if task is not None and task["status"] not in ("expired", "completed", "failed"):\n                    await database.fail_task(\n                        self.settings,\n                        task_id,\n                        attempted_count=int(task["attempted_count"]),\n                        successful_count=int(task["successful_count"]),\n                        failed_count=int(task["failed_count"]),\n                        # The "SearXNG image search failed" prefix is what the Node client\n                        # recognises as a retryable infrastructure failure.\n                        error_message=f"SearXNG image search failed: no proxy answered the downloads after {swap + 1} tries ({dead})",\n                    )\n                return\n            logger.info("Proxy did not answer; the task goes on with another proxy (swap %s/%s)", swap + 1, DEAD_PROXY_MAX_SWAPS)\n            await self._prepare_task_retry(task_id, task_type)\n\n    async def _run_with_one_lease(self, task_id: str, task_type: str, process) -> DeadProxyError | None:\n        """Runs the task on one lease. Returns the DeadProxyError when the\n        proxy of that lease answered nothing, else None."""\n        lease = await self.proxy_pool.acquire()\n        attempts = gateway_attempt_count(lease, self.settings.proxy_gateway_max_retries)\n        dead: DeadProxyError | None = None\n        try:\n            for attempt in range(1, attempts + 1):\n',
        ),
        (
            '                if not await self._should_retry_leased_task(task_id, lease, attempt, attempts):\n                    break\n        finally:\n            await self._record_lease_outcome(task_id, lease)\n            await self.proxy_pool.release(lease)\n\n    async def _prepare_task_retry(self, task_id: str, task_type: str) -> None:\n',
            '                if not await self._should_retry_leased_task(task_id, lease, attempt, attempts):\n                    break\n        except DeadProxyError as exc:\n            dead = exc\n        finally:\n            if dead is not None:\n                await self.proxy_pool.mark_failure(lease)\n                if lease.url:\n                    await database.mark_proxy_result(self.settings, lease.url, ok=False, error=str(dead))\n            else:\n                await self._record_lease_outcome(task_id, lease)\n            await self.proxy_pool.release(lease)\n        return dead\n\n    async def _prepare_task_retry(self, task_id: str, task_type: str) -> None:\n',
        ),
    ],
}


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
