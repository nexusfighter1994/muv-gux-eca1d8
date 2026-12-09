# vf-custom:search-asyncio-loop-v1 (2026-12-01) - NOT the uvloop library. This file sits in the search app's folder
# (/app/engines/search) so that the search app (uvicorn app.main:app, port 8093) runs on Python's own asyncio loop.
#
# Why: three times (21.11., 23.11., 01.12.2026) the search database began with "HTTP/1.1 200 OK ... server: uvicorn":
# the descriptor of an open connection was closed by something else, the freed number went to the database file that
# was opened next, and the server wrote its answer into the database. Every image search failed until someone gave
# the app a new database (01.12.: 91 minutes). uvloop writes with write(), which also works on a file. Python's own
# loop writes with send(), which the kernel refuses on a file (ENOTSOCK): the stray answer is lost, the database
# stays whole, one request fails. Shown with claude-watch/staging-search-fresh-20261201/stale-fd-trial.py.
#
# How: uvicorn picks its loop with "import uvloop" and falls back to asyncio when that import fails. For the search
# app this file answers the import with ImportError. Every other program started in this folder (SearXNG, tests)
# gets the real uvloop library through it, unchanged.
#
# Off: rename this file (claude-watch/search-loop-switch.sh off) and restart the search app.
import importlib.machinery
import importlib.util
import os
import sys


def _is_search_app():
    try:
        with open('/proc/self/cmdline', 'rb') as handle:
            words = handle.read().split(b'\0')
    except OSError:
        return False
    return b'app.main:app' in words and b'8093' in words


if _is_search_app():
    raise ImportError('uvloop is switched off for the search app (vf-custom:search-asyncio-loop-v1)')

_here = os.path.dirname(os.path.abspath(__file__))
_elsewhere = [entry for entry in sys.path if os.path.abspath(entry or os.getcwd()) != _here]
_spec = importlib.machinery.PathFinder.find_spec('uvloop', _elsewhere)
if _spec is None or _spec.loader is None:
    raise ImportError('uvloop is not installed')
_real = importlib.util.module_from_spec(_spec)
sys.modules[__name__] = _real
_spec.loader.exec_module(_real)
