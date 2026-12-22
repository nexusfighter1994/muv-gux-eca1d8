#!/usr/bin/env python3
# vf-segment-guard (2026-12-22): ends a hung subject cut-out (POST /segment, SAM) in the server's SigLIP engine.
# Seen 21.12. 23:24Z - 22.12. 00:15Z: one call kept the engine's only SAM lock (all threads idle, 12 days uptime), so every later call ran into
# the 180 s limit: 37 effects skipped, each holding the server's one SigLIP slot and its chapter for 3 minutes.
# Every 5 min: 3 or more "/segment ... timeout" lines in the last 10 min AND a small test picture without an answer in 150 s AND the engine
# used under 5 cpu-s meanwhile -> TERM (KILL after 15 s) for that engine only; the process manager starts it again (non-critical child).
# At most one restart per 30 min. Log /var/log/vf-segment-guard.log. usage: vf-segment-guard.py [--dry-run | --probe]
import base64, json, os, signal, subprocess, sys, time, zlib, struct

C, PAT, LOG, STATE = 'aufsetzen-vidforge', 'uvicorn app.main:app --host 127.0.0.1 --port 8094', '/var/log/vf-segment-guard.log', '/var/lib/vf-segment-guard.json'
MIN_TIMEOUTS, PROBE_SEC, IDLE_CPU, PAUSE = 3, 150, 5.0, 1800
PROBE = r'''
import json,os,sys,urllib.request
env=dict(x.split(b"=",1) for x in open("/proc/%s/environ"%sys.argv[1],"rb").read().split(b"\0") if b"=" in x)
r=urllib.request.Request("http://127.0.0.1:8094/segment",data=sys.stdin.buffer.read(),headers={"Authorization":"Bearer "+env[b"VIDFORGE_INTERNAL_TOKEN"].decode(),"Content-Type":"application/json"})
print(json.loads(urllib.request.urlopen(r,timeout=float(sys.argv[2])).read())["elapsed_sec"])
'''


def say(line):
    with open(LOG, 'a') as f: f.write(time.strftime('%Y-%m-%dT%H:%M:%SZ ', time.gmtime()) + line + '\n')


def picture(side=256):
    raw = b''.join(b'\0' + b''.join(b'\xc8\x3c\x28' if 60 < x < 190 and 60 < y < 190 else b'\xf0\xf0\xf0' for x in range(side)) for y in range(side))
    part = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    png = b'\x89PNG\r\n\x1a\n' + part(b'IHDR', struct.pack('>IIBBBBB', side, side, 8, 2, 0, 0, 0)) + part(b'IDAT', zlib.compress(raw)) + part(b'IEND', b'')
    return json.dumps({'image': 'data:image/png;base64,' + base64.b64encode(png).decode(), 'box': [.2, .2, .8, .8], 'max_side': 256}).encode()


def cpu(pid):
    f = open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()
    return (int(f[11]) + int(f[12])) / os.sysconf('SC_CLK_TCK')


def engine():
    out = subprocess.run(['pgrep', '-f', PAT], capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None


def probe(pid, seconds=PROBE_SEC):
    """seconds the cut-out took, or None when it did not answer"""
    try:
        r = subprocess.run(['nsenter', '-t', str(pid), '-n', 'python3', '-c', PROBE, str(pid), str(seconds)], input=picture(), capture_output=True, timeout=seconds + 20)
        return float(r.stdout) if r.returncode == 0 else None
    except (subprocess.TimeoutExpired, ValueError):
        return None


def timeouts():
    r = subprocess.run("docker logs --since 10m %s 2>&1 | grep -a 'segmentSubject failed' | grep -ac 'POST /segment: The operation was aborted due to timeout'" % C, shell=True, capture_output=True, text=True, timeout=60)
    return int(r.stdout.strip() or 0)


def main():
    pid = engine()
    if '--probe' in sys.argv: print('engine', pid, 'cut-out seconds', probe(pid)); return
    n = timeouts()
    if '--dry-run' in sys.argv: print('engine', pid, 'timeouts in 10 min', n); return
    if n < MIN_TIMEOUTS or not pid: return
    try: last = json.load(open(STATE))['at']
    except (OSError, ValueError, KeyError): last = 0
    if time.time() - last < PAUSE: return
    before = cpu(pid); took = probe(pid)
    try: used = cpu(pid) - before
    except OSError: return
    if took is not None or used > IDLE_CPU:
        say('%d timeouts, but the engine works (test %s s, %.0f cpu-s): left alone' % (n, took, used)); return
    json.dump({'at': time.time()}, open(STATE, 'w'))
    say('%d timeouts, no answer in %d s, %.1f cpu-s used: restarting engine %d' % (n, PROBE_SEC, used, pid))
    os.kill(pid, signal.SIGTERM)
    for _ in range(30):
        time.sleep(.5)
        if engine() != pid: break
    else: os.kill(pid, signal.SIGKILL)
    time.sleep(20); say('new engine %s, test %s s' % (engine(), probe(engine() or 0)))


if __name__ == '__main__': main()
