#!/usr/bin/env python3
"""vf-home-watchdog (2026-11-23). Owner: "Heute wird der Home-PC ... abstuerzen ... Stromausfall ... Schau, dass
dann VidForge keine Probleme macht." Runs every minute from /etc/cron.d/vf-home-watchdog on the SERVER, so it keeps
working while the Home PC (and the observation session on it) is gone.

1) Home tunnels. The server sshd has ClientAliveInterval 0, so after a power cut at home the SSH forwards stay bound
   to dead sshd sessions for 15 min (busy) up to ~2 h (idle). Requests into such a forward hang instead of failing,
   and Home cannot bind the forward again when it is back (seen 12.11., 19.11., 21.11.).
   A forward is treated as dead only if ALL of this holds:
     - it has a listener owned by sshd / sshd-session,
     - the probe (GET /health through the forward) TIMED OUT in FAIL_LIMIT consecutive runs
       (a refused/reset answer means the peer is alive and is never counted),
     - the Home end of that SSH connection has sent nothing for more than SILENT_S seconds, read after the probe
       (the Home ssh clients send a keepalive every 10 s, and any live peer answers the probe's channel open).
   Then the owning sshd session gets SIGTERM: the app sees Home as away at once and Home can rebind on return.
2) Memory guard for unattended hours (the agreed fallback of 22.11.): kernel OOM in the last 5 min, or
   MemAvailable below LOW_MB in LOW_RUNS consecutive runs -> maxRecovering in vf-home-motion-dispatch.json back to 2.
   It never raises a value and touches nothing else.

Log (changes only): /var/log/vf-home-watchdog.log. Off: touch /opt/aufsetzen/claude-watch/vf-home-watchdog.off
Usage: vf-home-watchdog.py [--dry | --selftest]
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time

RUNTIME = '/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime'
STATE = os.environ.get('VF_WD_STATE', '/run/vf-home-watchdog.json')      # tests use their own state file
OFF = '/opt/aufsetzen/claude-watch/vf-home-watchdog.off'
KNOB = RUNTIME + '/vf-home-motion-dispatch.json'
BIND = '10.0.3.1'
# VF_WD_EXTRA_TCP=18999 adds a throwaway forward for an end-to-end test of the kill path (never set in cron)
EXTRA_TCP = tuple(int(p) for p in os.environ.get('VF_WD_EXTRA_TCP', '').split(',') if p.strip().isdigit())
TCP_PORTS = (18191, 18194, 18291, 18391, 18491, 18591) + EXTRA_TCP
SOCKS = ('health-ffmpeg', 'health-siglip', 'motion-validation', 'ocr')
PROBE_S = 8
FAIL_LIMIT = 2  # 2026-12-15: 3 -> 2. Home line dropped every ~15 min that night; each drop cost ~3 min of Home. The 60-s peer
#                silence check is what proves a session dead (keepalives every 5-10 s); the timeout count only confirms it.
SILENT_S = 60
LOW_MB = 8192
LOW_RUNS = 10
SSHD_NAMES = ('sshd', 'sshd-session')


def log(msg):
    print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), msg, flush=True)


def run(args, timeout=20):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except Exception:
        return None


def probe(curl_target):
    """'ok' = any HTTP answer came back through the forward; 'timeout' = nothing within PROBE_S; else 'error'."""
    r = run(['curl', '-s', '-o', '/dev/null', '-m', str(PROBE_S), '-w', '%{http_code}'] + curl_target, PROBE_S + 6)
    if r is None:
        return 'timeout'
    if r.returncode == 0 and r.stdout.strip() not in ('', '000'):
        return 'ok'
    return 'timeout' if r.returncode == 28 else 'error'


def listener_pids():
    """Forward name -> pid of the process that owns its listener (None = no listener)."""
    out = {}
    tcp = run(['ss', '-ltnpH'])
    unix = run(['ss', '-lxpH'])
    tcp_text = tcp.stdout if tcp else ''
    unix_text = unix.stdout if unix else ''
    for port in TCP_PORTS:
        pid = None
        for line in tcp_text.splitlines():
            if f'{BIND}:{port} ' in line:
                m = re.search(r'pid=(\d+)', line)
                pid = int(m.group(1)) if m else None
                break
        out[f'tcp {port}'] = pid
    for name in SOCKS:
        pid = None
        for line in unix_text.splitlines():
            if f'home-{name}.sock' in line:
                m = re.search(r'pid=(\d+)', line)
                pid = int(m.group(1)) if m else None
                break
        out[f'sock {name}'] = pid
    return out


def parse_silence(text):
    """ss -tinpH 'sport = :22' output -> {pid: seconds since the peer last sent a packet}."""
    out = {}
    head = None
    for line in text.splitlines():
        if line[:1] not in (' ', '\t'):
            head = line
            continue
        if head is None:
            continue
        # ss leaves "lastrcv:" out when it is 0 ms (a packet arrived just now): that reads as 0 s, not as unknown
        m = re.search(r'lastrcv:(\d+)', line)
        sec = int(m.group(1)) / 1000.0 if m else 0.0
        for pid in re.findall(r'pid=(\d+)', head):
            p = int(pid)
            out[p] = min(sec, out.get(p, sec))
        head = None
    return out


def peer_silence():
    r = run(['ss', '-tinpH', 'sport = :22'])
    return parse_silence(r.stdout) if r else {}


def should_kill(timeouts, silent_s, ok_count):
    """Pure decision. silent_s None = the SSH connection of the owner could not be read."""
    if timeouts < FAIL_LIMIT:
        return False
    if silent_s is None:
        return ok_count == 0 and timeouts >= FAIL_LIMIT + 2
    return silent_s > SILENT_S


def comm(pid):
    try:
        return open(f'/proc/{pid}/comm').read().strip()
    except OSError:
        return ''


def mem_available_mb():
    for line in open('/proc/meminfo'):
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
    return None


def kernel_oom_recent():
    r = run(['journalctl', '-k', '--since', '-5 min', '--no-pager', '-o', 'cat'], 20)
    return r.stdout.count('Out of memory') if r else 0


def set_maxrecovering_2(reason, dry):
    try:
        d = json.load(open(KNOB, encoding='utf-8'))
    except Exception as e:
        log(f'memory guard: cannot read knob ({e})')
        return False
    cur = d.get('maxRecovering')
    if not isinstance(cur, (int, float)) or cur <= 2:
        return False
    if dry:
        log(f'memory guard (dry): would set maxRecovering {cur} -> 2 ({reason})')
        return True
    backup = KNOB + '.before-watchdog-maxrec2'
    if not os.path.exists(backup):
        shutil.copy2(KNOB, backup)
    d['maxRecovering'] = 2
    d['_note_watchdog'] = (time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()) + f' vf-home-watchdog: maxRecovering {cur} -> 2 ({reason}). '
                           'Agreed fallback of 22.11. (avail < 8 GB or kernel OOM). Back: set the value the owner wants; backup next to this file.')
    st = os.stat(KNOB)
    tmp = KNOB + '.wdtmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, indent=2, ensure_ascii=False)
        f.write('\n')
    os.chown(tmp, st.st_uid, st.st_gid)
    os.chmod(tmp, st.st_mode & 0o777)
    os.replace(tmp, KNOB)
    log(f'memory guard: maxRecovering {cur} -> 2 ({reason})')
    return True


def selftest():
    assert should_kill(1, 999, 0) is False
    assert should_kill(2, 61, 0) is True, "two timed-out probes and a peer silent > 60 s"
    assert should_kill(3, 59, 0) is False and should_kill(2, 59, 9) is False, 'peer spoke within the last minute: alive'
    assert should_kill(3, 61, 9) is True, 'stale session while other forwards work (19./21.11. pattern)'
    assert should_kill(3, None, 0) is False and should_kill(4, None, 0) is True
    assert should_kill(9, None, 1) is False, 'unknown peer state and Home answers elsewhere: leave it'
    sample = ('ESTAB 0 164 198.51.100.10:22 203.0.113.20:65089 users:(("sshd-session",pid=2397138,fd=7),("sshd-session",pid=2395974,fd=7))\n'
              '\t bbr wscale:8,11 rto:240 lastsnd:120 lastrcv:9040 lastack:44\n'
              'ESTAB 0 0 198.51.100.10:22 203.0.113.20:50001 users:(("sshd-session",pid=7,fd=7))\n'
              '\t cubic lastsnd:1 lastrcv:300500 lastack:300500\n'
              'ESTAB 0 0 198.51.100.10:22 203.0.113.20:50002 users:(("sshd-session",pid=7,fd=9))\n'
              '\t cubic lastsnd:1 lastrcv:2000 lastack:2000\n'
              'ESTAB 0 0 198.51.100.10:22 203.0.113.20:50003 users:(("sshd-session",pid=8,fd=9))\n'
              '\t cubic lastsnd:1 lastack:1\n')
    s = parse_silence(sample)
    assert s == {2397138: 9.04, 2395974: 9.04, 7: 2.0, 8: 0.0}, s
    # a listener that accepts and never answers must read as 'timeout'; a closed port must not
    srv = socket.socket()
    srv.bind(('127.0.0.1', 0))
    srv.listen(4)
    port = srv.getsockname()[1]
    held = []
    threading.Thread(target=lambda: held.append(srv.accept()), daemon=True).start()
    t0 = time.time()
    assert probe([f'http://127.0.0.1:{port}/health']) == 'timeout'
    assert time.time() - t0 >= PROBE_S - 1
    srv.close()
    closed = socket.socket()
    closed.bind(('127.0.0.1', 0))
    cport = closed.getsockname()[1]
    closed.close()
    assert probe([f'http://127.0.0.1:{cport}/health']) == 'error'
    print('selftest ok')


def main():
    dry = '--dry' in sys.argv
    if '--selftest' in sys.argv:
        return selftest()
    if os.path.exists(OFF) and not dry:
        return
    try:
        state = json.load(open(STATE))
    except Exception:
        state = {}
    fw = state.get('fw', {})

    pids = listener_pids()
    targets = {}
    for port in TCP_PORTS:
        targets[f'tcp {port}'] = [f'http://{BIND}:{port}/health']
    for name in SOCKS:
        targets[f'sock {name}'] = ['--unix-socket', f'{RUNTIME}/home-{name}.sock', 'http://x/health']
    results = {}

    def work(n):
        results[n] = probe(targets[n]) if pids.get(n) else 'missing'

    threads = [threading.Thread(target=work, args=(n,)) for n in targets]
    for t in threads:
        t.start()
    for t in threads:
        t.join(PROBE_S + 10)
    silence = peer_silence()          # read AFTER the probes
    ok_count = sum(1 for r in results.values() if r == 'ok')

    changes, killed = [], set()
    for n in targets:
        r = results.get(n, 'timeout')
        prev = fw.get(n, {})
        t = prev.get('t', 0) + 1 if r == 'timeout' else 0
        if r != prev.get('last'):
            changes.append(f'{n} {prev.get("last", "?")}->{r}')
        fw[n] = {'t': t, 'last': r}
        pid = pids.get(n)
        sil = silence.get(pid) if pid else None
        if dry:
            print(f'{n:24s} {r:8s} timeouts {t} owner {pid} {comm(pid) if pid else "-":13s} peer silent {sil if sil is None else round(sil, 1)} s '
                  f'kill {should_kill(t, sil, ok_count) if r == "timeout" else False}')
            continue
        if r == 'timeout' and pid and pid not in killed and should_kill(t, sil, ok_count) and comm(pid) in SSHD_NAMES:
            try:
                os.kill(pid, 15)
                killed.add(pid)
                log(f'killed dead sshd session {pid} holding {n} (timeouts {t}, peer silent {sil if sil is None else round(sil)} s, forwards ok {ok_count})')
            except OSError as e:
                log(f'kill {pid} for {n} failed: {e}')

    away = ok_count == 0
    if changes and not dry:
        log('forwards: ' + '; '.join(changes) + f' | ok {ok_count}/{len(targets)}')
    if not dry:
        if away and not state.get('away_since'):
            state['away_since'] = int(time.time())
            log('HOME AWAY: no forward answers; the app works server-only (plus pods by its own rules)')
        elif not away and state.get('away_since'):
            log(f'HOME BACK after {int((time.time() - state["away_since"]) / 60)} min: {ok_count}/{len(targets)} forwards answer')
            state['away_since'] = None

    avail = mem_available_mb()
    oom = kernel_oom_recent()
    low = state.get('low', 0) + 1 if (avail is not None and avail < LOW_MB) else 0
    if oom > 0:
        set_maxrecovering_2(f'kernel OOM x{oom} in the last 5 min, avail {avail} MB', dry)
    elif low >= LOW_RUNS:
        set_maxrecovering_2(f'MemAvailable below {LOW_MB} MB for {low} min, now {avail} MB', dry)
    if dry:
        print(f'forwards ok {ok_count}/{len(targets)} | avail {avail} MB low-runs {low} | kernel OOM 5 min {oom}')
        return
    state.update({'fw': fw, 'low': low, 'last_run': int(time.time()), 'avail_mb': avail, 'ok': ok_count})
    tmp = STATE + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(state, f)
    os.replace(tmp, STATE)


if __name__ == '__main__':
    main()
