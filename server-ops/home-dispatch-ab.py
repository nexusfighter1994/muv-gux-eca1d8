"""home-dispatch-ab.py (2026-12-21, owner: "unser ziel ist so schnell wie moglich auftrage rauszuballern"):
clean A/B of the Home dispatch limit without worker restarts. Runs on the Home PC.
1. waits until the server has <= 1 Home recovery waiting (after a worker restart they throttle the dispatch);
2. measures Home jobs/min (runtime/job-shapes.jsonl) for A minutes with slots A, then with slots B;
3. keeps the better value (B only if at least 10 % better) and prints everything.
usage: python home-dispatch-ab.py [slotsA=48] [slotsB=72] [minutes=5]
"""
import json, subprocess, sys, time
from pathlib import Path

A, B, MIN = (int(x) for x in (sys.argv[1:4] + ['48', '72', '5'][len(sys.argv) - 1:]))
SSH = ['ssh', '-i', r'C:\Users\user\.ssh\server_ed25519', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'root@YOUR.SERVER.IP']
SHAPES = Path(r'E:\VidForgeHomeBoost\vf-speed-20261002\ffmpeg\runtime\job-shapes.jsonl')
REC = ("const m=globalThis.__vfHomeRecoveryItems;const a=m instanceof Map?[...m.values()]:[];"
       "a.filter(x=>!x.started&&!(x.controller&&x.controller.signal&&x.controller.signal.aborted)).length")


def ssh(cmd, t=60):
    r = subprocess.run(SSH + [cmd], capture_output=True, text=True, timeout=t)
    return r.stdout.strip()


def recoveries():
    import base64
    e = base64.b64encode(('(()=>{' + REC.replace('a.filter', 'return a.filter') + '})()').encode()).decode()
    out = ssh(f'docker exec -e PORT=9229 aufsetzen-vidforge timeout 30 node /tmp/evp.mjs {e}')
    try:
        return int(out.splitlines()[-1])
    except (ValueError, IndexError):
        return None


def set_slots(n, prefetch=3):
    body = '{"slots":%d}' % n if n <= 58 else '{"slots":%d,"prefetch":%d}' % (n, prefetch)
    print(time.strftime('%H:%M:%S'), 'set', body, '->', ssh("docker exec aufsetzen-vidforge sh -c 'printf %s " + repr(body).replace("'", '"').replace('"{', "'\"'\"'{").replace('}"', "}'\"'\"'") + " > /data/runtime/pc-home-dispatch-limit.json && cat /data/runtime/pc-home-dispatch-limit.json'"), flush=True)


def jobs(t0, t1):
    size = SHAPES.stat().st_size
    with open(SHAPES, 'rb') as f:
        f.seek(max(0, size - 4_000_000)); f.readline()
        rows = [json.loads(l) for l in f if l.strip().startswith(b'{')]
    sel = [r for r in rows if t0 <= r['t'] < t1]
    return len(sel), sum(r['lane'] == 'gpu' for r in sel)


def measure(label):
    t0 = time.time(); caps = []
    while time.time() - t0 < MIN * 60:
        time.sleep(30)
        r = recoveries(); caps.append(r)
    n, g = jobs(t0, time.time())
    rate = n / MIN
    print(time.strftime('%H:%M:%S'), f'{label}: {rate:.1f} Home jobs/min ({100 * g / max(1, n):.0f} % GPU), waiting recoveries seen {caps}', flush=True)
    return rate


t0 = time.time()
while time.time() - t0 < 20 * 60:
    r = recoveries()
    print(time.strftime('%H:%M:%S'), 'waiting recoveries', r, flush=True)
    if r is not None and r <= 1:
        break
    time.sleep(60)
set_slots(A); time.sleep(60)
ra = measure(f'slots {A}')
set_slots(B); time.sleep(60)
rb = measure(f'slots {B}')
if rb >= ra * 1.1:
    print(f'KEEP {B} ({rb:.1f} vs {ra:.1f}/min)')
else:
    set_slots(A); print(f'BACK TO {A} ({rb:.1f} vs {ra:.1f}/min)')
