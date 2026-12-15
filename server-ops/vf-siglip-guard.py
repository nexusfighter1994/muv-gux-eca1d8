#!/usr/bin/env python3
# vf-siglip-guard (24.11.2026): keeps the Home SigLIP queue from standing still.
# Cause seen 24.11.: the candidate cap (/data/runtime/vf-siglip-candidate-cap.json, hot knob) counts
# Home scopes that are still preparing (images loading before the embed). With cap 3, three slow
# preparers blocked all 175-214 waiting ranks while the Home GPU sat idle (submitted 0, active_tasks 0).
# This guard reads /api/pc-boost (HTTP, no inspector) every 2 minutes. When the cap is fully used by
# candidates, nothing is submitted to Home and work waits, for STALL_ROUNDS checks in a row (4 min), it raises
# the cap by STEP (at most MAX_CAP and never above the Home capacity). It never lowers the cap.
# Log: /var/log/vf-siglip-guard.log (only changes and stalls). Usage: vf-siglip-guard.py [--dry-run]
import json, os, subprocess, sys, time

C = 'aufsetzen-vidforge'
HELPER = '/opt/aufsetzen/claude-watch/vfget2.py'
CAPFILE = '/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime/vf-siglip-candidate-cap.json'
STATE = '/var/lib/vf-siglip-guard.json'
LOG = '/var/log/vf-siglip-guard.log'
MIN_QUEUED, STALL_ROUNDS, STEP, MAX_CAP = 20, 2, 2, 10
DRY = '--dry-run' in sys.argv


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def log(line):
    with open(LOG, 'a') as f:
        f.write(now() + ' ' + line + '\n')


def queue_stats():
    with open(HELPER, 'rb') as src:
        out = subprocess.run(['docker', 'exec', '-i', C, 'python3', '-', '/api/pc-boost'], stdin=src,
                             capture_output=True, timeout=120).stdout
    body = json.loads(out)['/api/pc-boost']['body']
    return body.get('homeSiglipQueue') or {}


def next_cap(cap, capacity):
    limit = min(MAX_CAP, capacity) if capacity > 0 else MAX_CAP
    return max(cap, min(cap + STEP, limit))


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {'stall': 0}


def main():
    q = queue_stats()
    cap = int(q.get('candidateCap') or 0)
    capacity = int(q.get('capacity') or 0)
    queued = int(q.get('queued') or 0)
    submitted = int(q.get('submitted') or 0)
    candidates = int(q.get('candidateActive') or 0)
    st = load_state()
    stalled = capacity > 0 and queued >= MIN_QUEUED and submitted == 0 and cap > 0 and candidates >= cap
    st['stall'] = st.get('stall', 0) + 1 if stalled else 0
    st['last'] = {'at': now(), 'cap': cap, 'capacity': capacity, 'queued': queued, 'submitted': submitted,
                  'candidates': candidates, 'preparing': q.get('preparing'), 'completed': q.get('completed')}
    msg = 'cap %d capacity %d candidates %d submitted %d queued %d' % (cap, capacity, candidates, submitted, queued)
    if stalled:
        log('stall %d/%d: %s' % (st['stall'], STALL_ROUNDS, msg))
    if st['stall'] >= STALL_ROUNDS:
        new = next_cap(cap, capacity)
        if new > cap:
            if DRY:
                print('would raise cap', cap, '->', new)
            else:
                tmp = CAPFILE + '.tmp'
                with open(tmp, 'w') as f:
                    f.write(json.dumps({'cap': new}))
                os.replace(tmp, CAPFILE)
                log('raised cap %d -> %d (%s)' % (cap, new, msg))
            st['stall'] = 0
            st['raisedAt'] = now()
        elif st['stall'] == STALL_ROUNDS:
            log('stall at cap limit %d, not raised (%s)' % (cap, msg))
    if DRY:
        print(json.dumps(st))
    else:
        with open(STATE, 'w') as f:
            json.dump(st, f)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        if DRY:
            raise
        log('error ' + type(error).__name__ + ': ' + str(error)[:200])
