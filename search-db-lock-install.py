"""Eliminate SQLite lock storms in the embedded search engine (2026-11-28).

Stock /app/engines/search/app/database.py ran `PRAGMA journal_mode = WAL` on every
new aiosqlite connection and executed concurrent writes without process-local write
serialization or bounded busy retries. Under 20+ concurrent search workers that
triggers SQLITE_BUSY / "database is locked" storms.

This idempotent, AST-verified patch aligns search/app/database.py with
siglip/app/database.py:
- Set persistent `PRAGMA journal_mode = WAL` once in `init_database()`.
- Configure `busy_timeout = 30000`, `synchronous = NORMAL`, `temp_store = MEMORY`,
  and `foreign_keys = ON` per connection in `_connect()`.
- Serialize write transactions per event loop + resolved database path via
  `connect_write_db()` while keeping readers concurrent.
- Wrap database operations in bounded exponential retry `_with_locked_retry()`.
"""
import ast
from pathlib import Path
import sys

MARKER = '# vf-custom:search-db-lock-v1'

OLD_IMPORTS = """from __future__ import annotations

import json
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any"""

NEW_IMPORTS = """from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import uuid
import weakref
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any, TypeVar"""

TIMEOUT_ANCHOR = "SQLITE_BUSY_TIMEOUT_SECONDS = 30.0\n"

HELPERS_BLOCK = """SQLITE_BUSY_TIMEOUT_SECONDS = 30.0
SQLITE_BUSY_TIMEOUT_MS = int(SQLITE_BUSY_TIMEOUT_SECONDS * 1000)
SQLITE_RETRY_ATTEMPTS = 6
SQLITE_RETRY_BASE_DELAY = 0.05

logger = logging.getLogger(__name__)
_T = TypeVar("_T")
_WRITER_LOCKS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]] = (
    weakref.WeakKeyDictionary()
)


class DatabaseBusyError(aiosqlite.OperationalError):
    \"\"\"A database operation exhausted its bounded contention retries.\"\"\"


def is_busy_error(exc: aiosqlite.OperationalError) -> bool:
    code = getattr(exc, "sqlite_errorcode", None)
    if code is not None:
        return code & 0xFF in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
    message = str(exc).lower()
    return any(
        text in message
        for text in (
            "database is locked",
            "database locked",
            "database table is locked",
            "database schema is locked",
        )
    )


def _get_writer_lock(settings: Settings) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    per_loop = _WRITER_LOCKS.get(loop)
    if per_loop is None:
        per_loop = {}
        _WRITER_LOCKS[loop] = per_loop
    key = str(settings.database_path.resolve())
    lock = per_loop.get(key)
    if lock is None:
        lock = asyncio.Lock()
        per_loop[key] = lock
    return lock


async def _with_locked_retry(operation: Callable[[], Awaitable[_T]]) -> _T:
    for attempt in range(SQLITE_RETRY_ATTEMPTS):
        try:
            return await operation()
        except aiosqlite.OperationalError as exc:
            if not is_busy_error(exc):
                raise
            if attempt == SQLITE_RETRY_ATTEMPTS - 1:
                raise DatabaseBusyError("SQLite contention retries exhausted") from exc
            delay = SQLITE_RETRY_BASE_DELAY * (2**attempt)
            logger.warning(
                "SQLite database locked; retrying",
                extra={"retry_attempt": attempt + 1, "retry_delay_seconds": delay},
            )
            await asyncio.sleep(delay)
    raise AssertionError("unreachable")
"""

OLD_CONNECT_BLOCK = """    # Large render batches create tasks while image/proxy workers commit
    # results. SQLite's default five-second wait is too short under that load.
    connection = await aiosqlite.connect(settings.database_path, timeout=SQLITE_BUSY_TIMEOUT_SECONDS)
    connection.row_factory = aiosqlite.Row
    try:
        await connection.execute("PRAGMA foreign_keys = ON")
        await connection.execute("PRAGMA journal_mode = WAL")
    except BaseException:"""

NEW_CONNECT_BLOCK = """    # Large render batches create tasks while image/proxy workers commit
    # results. SQLite's default five-second wait is too short under that load.
    # WAL is persistent and set once in init_database() (matching siglip/app/database.py);
    # running PRAGMA journal_mode = WAL on every connection causes lock storms under 20 workers.
    connection = await aiosqlite.connect(settings.database_path, timeout=SQLITE_BUSY_TIMEOUT_SECONDS)
    connection.row_factory = aiosqlite.Row
    try:
        await connection.execute(f"PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS}")
        await connection.execute("PRAGMA synchronous = NORMAL")
        await connection.execute("PRAGMA temp_store = MEMORY")
        await connection.execute("PRAGMA foreign_keys = ON")
    except BaseException:"""

OLD_CONNECT_DB = """@asynccontextmanager
async def connect_db(settings: Settings):
    connection = await _connect(settings)
    try:
        yield connection
    finally:
        await connection.close()
"""

NEW_CONNECT_DB = OLD_CONNECT_DB + """

@asynccontextmanager
async def connect_write_db(settings: Settings):
    # Serialize short write transactions inside this process (matching siglip/app/database.py).
    # Readers remain concurrent; retry backoff sleeps happen outside this context.
    async with _get_writer_lock(settings):
        async with connect_db(settings) as db:
            yield db
"""


def _indent_lines(lines):
    return [('    ' + line) if line.strip() else '\n' for line in lines]


def _wrap_async_db_functions(source):
    tree = ast.parse(source)
    lines = source.splitlines(keepends=True)
    replacements = []
    wrapped_count = 0

    for node in tree.body:
        if not isinstance(node, ast.AsyncFunctionDef):
            continue
        if node.name in ('_connect', 'connect_db', 'connect_write_db', '_with_locked_retry'):
            continue
        # Find top-level AsyncWith using connect_db(settings) as db
        aw_indices = []
        for idx, stmt in enumerate(node.body):
            if isinstance(stmt, ast.AsyncWith):
                seg = ast.get_source_segment(source, stmt) or ''
                if seg.startswith('async with connect_db(settings) as db:'):
                    aw_indices.append((idx, stmt))
        if not aw_indices:
            continue
        if len(aw_indices) != 1:
            raise RuntimeError(f'Ambiguous connect_db blocks in {node.name} ({len(aw_indices)})')

        aw_pos, aw_stmt = aw_indices[0]
        aw_start = aw_stmt.lineno - 1  # 0-based line index
        fn_end = node.end_lineno       # exclusive 0-based line index
        aw_end = aw_stmt.end_lineno    # exclusive 0-based line index

        aw_seg = ''.join(lines[aw_start:aw_end])
        is_write = 'await db.commit()' in aw_seg
        conn_call = 'connect_write_db(settings)' if is_write else 'connect_db(settings)'

        if node.name == 'upsert_page_cache':
            # Keep the follow-up get_page_cache() call outside the writer lock.
            tail_stmts = node.body[aw_pos + 1:]
            tail_seg = ''.join(lines[aw_end:fn_end])
            if not tail_stmts or 'await get_page_cache(settings, page_cache_id)' not in tail_seg:
                raise RuntimeError('Unexpected upsert_page_cache tail structure')
            block_lines = list(lines[aw_start:aw_end])
            block_lines[0] = block_lines[0].replace('connect_db(settings)', 'connect_write_db(settings)', 1)
            new_lines = (
                ['    async def _write() -> str:\n']
                + _indent_lines(block_lines)
                + ['            return page_cache_id\n', '\n', '    page_cache_id = await _with_locked_retry(_write)\n']
                + lines[aw_end:fn_end]
            )
            replacements.append((aw_start, fn_end, new_lines))
            wrapped_count += 1
            continue

        block_lines = list(lines[aw_start:fn_end])
        block_lines[0] = block_lines[0].replace('connect_db(settings)', conn_call, 1)
        if node.name == 'init_database':
            block_lines.insert(1, '        await db.execute("PRAGMA journal_mode = WAL")\n')
        indented = _indent_lines(block_lines)
        new_lines = ['    async def _op():\n'] + indented + ['\n', '    return await _with_locked_retry(_op)\n']
        replacements.append((aw_start, fn_end, new_lines))
        wrapped_count += 1

    if wrapped_count < 20:
        raise RuntimeError(f'Too few search database functions matched ({wrapped_count})')

    for start, end, new_lines in sorted(replacements, key=lambda r: r[0], reverse=True):
        lines[start:end] = new_lines
    return ''.join(lines)


def patch_database(text):
    if MARKER in text:
        if text.count(MARKER) != 1 or 'async def connect_write_db(' not in text or 'async def _with_locked_retry(' not in text:
            raise RuntimeError('Search DB lock patch marker or helpers invalid')
        return text

    # Already live-patched before marker existed? Verify all required pieces and append marker.
    if 'async def connect_write_db(' in text and 'async def _with_locked_retry(' in text and NEW_CONNECT_BLOCK in text:
        result = text.rstrip('\n') + '\n' + MARKER + '\n'
        ast.parse(result)
        return result

    for label, needle in (
        ('imports', OLD_IMPORTS),
        ('timeout', TIMEOUT_ANCHOR),
        ('_connect', OLD_CONNECT_BLOCK),
        ('connect_db', OLD_CONNECT_DB),
    ):
        if text.count(needle) != 1:
            raise RuntimeError(f'Native search database.py {label} fingerprint missing or ambiguous')

    patched = text
    patched = patched.replace(OLD_IMPORTS, NEW_IMPORTS, 1)
    patched = patched.replace(TIMEOUT_ANCHOR, HELPERS_BLOCK, 1)
    patched = patched.replace(OLD_CONNECT_BLOCK, NEW_CONNECT_BLOCK, 1)
    patched = patched.replace(OLD_CONNECT_DB, NEW_CONNECT_DB, 1)
    patched = _wrap_async_db_functions(patched)
    patched = patched.rstrip('\n') + '\n' + MARKER + '\n'

    # Fail-closed verification: syntax + no per-connection WAL pragma left in _connect.
    tree = ast.parse(patched)
    connect_fn = next((n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == '_connect'), None)
    if connect_fn is None or any(
        isinstance(n, ast.Constant) and isinstance(n.value, str) and 'journal_mode' in n.value.lower()
        for n in ast.walk(connect_fn)
    ):
        raise RuntimeError('Post-patch _connect verification failed')
    compile(patched, '<search-database>', 'exec')
    return patched


def install(path=Path('/app/engines/search/app/database.py')):
    target = Path(path)
    raw = target.read_bytes().decode('utf-8')
    crlf = '\r\n' in raw
    text = raw.replace('\r\n', '\n')
    patched = patch_database(text)
    if patched != text:
        target.write_bytes((patched.replace('\n', '\r\n') if crlf else patched).encode('utf-8'))
    return {'search.dbLockSerialize': 'ok'}


if __name__ == '__main__':
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/app/engines/search/app/database.py')
    print(install(target))