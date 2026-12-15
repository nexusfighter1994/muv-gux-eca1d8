#!/usr/bin/env python3
"""search-flush.py CUTOFF_ISO [--dry] -- runs INSIDE the vidforge container as the search app's user (uid 10001).

Sets every image/web search task that is still waiting ('queued' or 'processing') and was created before CUTOFF_ISO
to 'expired', the same fields the app's own expire_task() writes. Nothing is removed: rows and files stay for the
app's own cleanup.

Why: when the search app falls behind, the API's POST /api/search/images times out before the app answers. The API
then has no task id, so it cannot cancel; the task is still created later and worked through for nobody. The workers
take the oldest task first, so they only serve tasks whose client left long ago and every live request times out as
well (seen 09.12.2026 18:42-19:10Z after the update restart: 836 waiting, 0 with images in 10 minutes)."""
import datetime
import sqlite3
import sys

cutoff = sys.argv[1]
dry = len(sys.argv) > 2 and sys.argv[2] == '--dry'
now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
db = sqlite3.connect('/data/engines/search/db.sqlite', timeout=60)
db.execute('PRAGMA busy_timeout = 60000')
where = "status IN ('queued', 'processing') AND created_at < ?"
count = db.execute('SELECT count(*) FROM tasks WHERE ' + where, (cutoff,)).fetchone()[0]
if dry:
    print('%d waiting tasks created before %s (dry run, nothing written)' % (count, cutoff))
else:
    cur = db.execute(
        'UPDATE tasks SET status = ?, completed_at = ?, expires_at = ?, error_message = ? WHERE ' + where,
        ('expired', now, now, 'backlog flushed: client gone (search-flush)', cutoff))
    db.commit()
    print('%d waiting tasks created before %s set to expired' % (cur.rowcount, cutoff))
db.close()
