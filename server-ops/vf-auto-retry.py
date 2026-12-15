#!/usr/bin/env python3
"""Auto-retry of failed VidForge videos (owner 02.12.2026 ~21:00Z: "wenn was failt wieder einreihen").

Every run (cron, every 10 min): videos in status 'failed' whose failure is at least MIN_AGE_MIN old get the app's
OWN retry (POST /api/queue/:id/retry handler, run in-process via the inspector; same as the web button: keeps
finished segments). At most MAX_TRIES per video (ledger), at most PER_RUN per run. No database writes by this
script. Off switch: touch /opt/aufsetzen/claude-watch/vf-auto-retry.off
"""
import json, os, sqlite3, subprocess, sys, time
from datetime import datetime, timezone

W = '/opt/aufsetzen/claude-watch'
DB = 'file:/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/vidforge.db?mode=ro'
LEDGER = f'{W}/vf-auto-retry-ledger.json'
LOG = '/var/log/vf-auto-retry.log'
OFF = f'{W}/vf-auto-retry.off'
C = 'aufsetzen-vidforge'
NODE = '/usr/local/bin/node.real'
MAX_TRIES, MIN_AGE_MIN, PER_RUN, MAX_AGE_H = 3, 10, 3, 48


def log(msg):
    line = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') + ' ' + msg
    with open(LOG, 'a') as f:
        f.write(line + '\n')
    print(line)


def main():
    if os.path.exists(OFF):
        return
    try:
        ledger = json.load(open(LEDGER))
    except Exception:
        ledger = {}
    db = sqlite3.connect(DB, uri=True, timeout=30)
    rows = db.execute("select id, updated_at, substr(coalesce(error,''),1,160) from queue_jobs where status='failed'").fetchall()
    db.close()
    now = time.time()
    todo = []
    for jid, upd, err in rows:
        try:
            ts = datetime.fromisoformat(upd.replace('Z', '+00:00')).timestamp()
        except Exception:
            continue
        age_min = (now - ts) / 60
        e = ledger.get(jid, {'tries': 0})
        if age_min < MIN_AGE_MIN or age_min > MAX_AGE_H * 60:
            continue
        if e['tries'] >= MAX_TRIES:
            if not e.get('gaveUpLogged'):
                log(f'give up {jid[:8]} after {e["tries"]} retries: {err}')
                e['gaveUpLogged'] = True
                ledger[jid] = e
            continue
        if e.get('lastFailAt') == upd:
            continue  # this failure was already retried
        todo.append((jid, upd, err))
    for jid, upd, err in todo[:PER_RUN]:
        open_ = subprocess.run(['docker', 'exec', C, 'curl', '-s', '-m', '3', '-o', '/dev/null', '-w', '%{http_code}', 'http://127.0.0.1:9229/json/version'],
                               capture_output=True, text=True).stdout.strip()
        if open_ != '200':
            log('inspector not open; no retry this run')
            break
        src = open(f'{W}/rp/af-retry.js').read().replace('__IDS__', json.dumps([jid]))
        tmp = f'/tmp/vf-auto-retry-{jid[:8]}.js'
        open(tmp, 'w').write(src)
        subprocess.run(['docker', 'cp', tmp, f'{C}:/tmp/vf-auto-retry.js'], check=True)
        out = subprocess.run(['docker', 'exec', C, 'timeout', '130', NODE, '/tmp/eva.mjs', '/tmp/vf-auto-retry.js'],
                             capture_output=True, text=True, timeout=180).stdout.strip()
        os.remove(tmp)
        e = ledger.get(jid, {'tries': 0})
        e['tries'] += 1
        e['lastFailAt'] = upd
        e['lastRetryAt'] = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        ledger[jid] = e
        log(f'retry {jid[:8]} (try {e["tries"]}/{MAX_TRIES}) -> {out[:200]} | failure: {err}')
    tmp = LEDGER + '.tmp'
    json.dump(ledger, open(tmp, 'w'), indent=1)
    os.replace(tmp, LEDGER)


if __name__ == '__main__':
    main()
