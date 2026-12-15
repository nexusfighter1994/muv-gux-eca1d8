#!/usr/bin/env python3
"""Age limit for FFlow input files that follows the videos in flight (2026-11-13).

History: a fixed 13 h limit deleted inputs that chunk compositions of long videos still needed
(CompositionSourceError, 2026-11-13 morning). A fixed 48 h limit fixes that but lets the folder grow by
3-5 GB per hour to 150-240 GB, on a disk with ~200 GB free.

Rule: keep inputs for as long as the oldest video that can still use them has existed, plus 3 hours.
"Can still use them" = running or pausing videos, and queued/paused/failed videos whose saved chunks are
younger than 48 h (they resume from saved work). Never below 13 h, never above 48 h. If the database
cannot be read, the limit is 48 h.
Usage: vf-inputs-retention.py [--dry]. Log: /var/log/vf-inputs-retention.log
"""
import calendar, os, sqlite3, sys, time

D = '/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data'
INPUTS = f'{D}/engines/fflow/media/inputs'
FLOOR_H, CAP_H, MARGIN_H = 30.0, 48.0, 3.0  # floor 13 -> 30 h on 2026-11-20: queued chunk compositions wait up to 8-15 h; with 13 h their inputs were deleted (pipeline failures 3754000f, 429c492d)


def age_hours(ts, now):
    try:
        return (now - calendar.timegm(time.strptime(str(ts)[:19].replace(' ', 'T'), '%Y-%m-%dT%H:%M:%S'))) / 3600
    except Exception:
        return None


def limit_hours(now=None, db_path=f'{D}/vidforge.db'):
    """Returns (hours, reason)."""
    now = now or time.time()
    try:
        db = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=20)
        rows = db.execute(
            "select q.id, q.status, min(c.created_at) from queue_jobs q join chunks c on c.job_id = q.id "
            "where q.status in ('running','pausing','paused','queued','failed') group by q.id").fetchall()
        db.close()
    except Exception as error:
        return CAP_H, f'database not readable ({type(error).__name__}): cap'
    oldest, who = 0.0, None
    for job, status, first_chunk in rows:
        a = age_hours(first_chunk, now)
        if a is None:
            return CAP_H, f'unreadable chunk time for {job[:8]}: cap'
        if status not in ('running', 'pausing') and a > CAP_H:
            continue  # saved work older than the cap: its inputs are gone at any setting
        if a > oldest:
            oldest, who = a, f'{job[:8]} {status}'
    hours = min(CAP_H, max(FLOOR_H, oldest + MARGIN_H))
    return hours, (f'oldest video in flight {who} {oldest:.1f} h' if who else 'no video in flight')


def main():
    dry = '--dry' in sys.argv
    now = time.time()
    hours, reason = limit_hours(now)
    cutoff = now - hours * 3600
    files = size = errors = 0
    for root, _dirs, names in os.walk(INPUTS):
        for name in names:
            path = os.path.join(root, name)
            try:
                st = os.lstat(path)
                if not os.path.isfile(path) or os.path.islink(path) or st.st_mtime >= cutoff:
                    continue
                files += 1; size += st.st_size
                if not dry:
                    os.remove(path)
            except OSError:
                errors += 1
    stamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now))
    print(f"{stamp} {'DRY ' if dry else ''}limit {hours:.1f} h ({reason}) | {'would delete' if dry else 'deleted'} {files} files, {size / 1e9:.2f} GB"
          + (f' | {errors} errors' if errors else ''), flush=True)


if __name__ == '__main__':
    main()
