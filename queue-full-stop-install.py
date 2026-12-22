"""Dispatcher stops at the active-video limit (2026-12-22, night watch: API main thread stalls of 2-4 s).

When a video slot frees up the dispatcher (2026.12.08.13 bundle: aJ) walks through ALL waiting videos (145) and prepares
every one twice before its start statement. Our own active-video limit (apply.py, node.maxActiveGate) refuses each start
after the first, but the refusal answers stopDispatch:false, so the walk goes on to the end - all on the main thread.
Stock has no limit, there the walk is right.

Change: a refused start answers stopDispatch:true when the limit is reached; any other refusal goes on as before. Videos
that do start take exactly the same steps. Live without a restart: server-ops/queue-full-stop-hot.mjs measure|on|status|undo.
Rollback: the bundle backup, or rebuild without this installer. Test: tests/test_queue_full_stop.py.
"""
import re

MARKER = '/* vf-custom:queue-full-stop-v1 */'

RX = re.compile(
    r"(if\(([\w$]+)\.prepare\(`UPDATE queue_jobs\s+SET status = 'running', started_at = @started_at, error = NULL,\s+available_at = NULL, updated_at = @updated_at"
    r"[^`]{0,400}?__vfCustom\.maxActiveVideos\(\) : \"1=1\"\}`\)\.run\(\{id:[\w$]+\.id,started_at:[\w$]+,updated_at:[\w$]+\}\)\.changes!==1\)return\{startedJob:null,stopDispatch:)!1\}")

FULL = ("""__vfCustom.modEnabled('queueLimit')&&%s.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE status IN ('running', 'pausing')").get().n"""
        ">=__vfCustom.maxActiveVideos()")


def patch_node(text):
    if MARKER in text:
        return text
    out, n = RX.subn(lambda m: m.group(1) + MARKER + FULL % m.group(2) + '}', text)
    if n != 1:
        raise RuntimeError(f'queue full stop: fingerprint missing or ambiguous ({n})')
    return out


if __name__ == '__main__':
    import sys
    src = open(sys.argv[1], encoding='utf-8').read()
    out = patch_node(src)
    print('changed' if out != src else 'unchanged', len(src), '->', len(out))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(out)
