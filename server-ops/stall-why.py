#!/usr/bin/env python3
"""stall-why.py [minutes] (2026-12-22): says why the API's main thread stood still, without touching the API.
Reads /proc 10 times a second (system call, cpu times, time waited for a processor) and keeps the last 40 s. For every log line
"main loop blocked for N s" it writes how that time was spent to /var/log/vf-stall-why.log: computing, kernel, waiting for a processor,
or sleeping in which system call, plus the API log lines just before the end. Complements syscall-watch.py."""
import collections, json, re, runpy, subprocess, sys, threading, time
W = runpy.run_path('/opt/aufsetzen/claude-watch/syscall-watch.py'); NAMES, IDLE = W['NAMES'], W['IDLE']
LOG = '/var/log/vf-stall-why.log'


def main():
    pid = W['api'](); base = '/proc/%s/task/%s/' % (pid, pid); ring = collections.deque(maxlen=420); lines = collections.deque(maxlen=400); out = open(LOG, 'a', 1)
    end = time.time() + 60 * float(sys.argv[1] if len(sys.argv) > 1 else 60); out.write('=== %s start pid %s\n' % (time.strftime('%FT%TZ', time.gmtime()), pid))
    log = subprocess.Popen(['docker', 'logs', '-f', '--since', '1s', 'aufsetzen-vidforge'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors='replace')

    def follow():
        for l in log.stdout:
            now = time.time(); m = re.search(r'main loop blocked for ([\d.]+) s', l)
            if not m: lines.append((now, re.sub(r'\S+://\S+', 'URL', l)[:170])); continue
            n = float(m[1]); time.sleep(.3); w = [r for r in list(ring) if now - n - .6 <= r[0] <= now]
            if len(w) < 3: out.write('%s %.1f s: zu wenig Proben\n' % (time.strftime('%TZ', time.gmtime(now)), n)); continue
            a, b = w[0], w[-1]; c = collections.Counter(NAMES.get(r[1], r[1]) for r in w if r[1] is not None and r[1] not in IDLE)
            out.write('%s blockiert %.1f s: rechnet %.1f, Kernel %.1f, wartet auf CPU %.1f | Systemaufrufe %s | Fehlseiten von Platte %d\n' % (
                time.strftime('%TZ', time.gmtime(now)), n, (b[2] - a[2]) / 100, (b[3] - a[3]) / 100, (b[4] - a[4]) / 1e9, dict(c.most_common(4)), b[5] - a[5]))
            for t, x in [i for i in list(lines) if i[0] >= now - .3][:3] + [i for i in list(lines) if now - n - 1.5 <= i[0] < now - n + .4][-3:]: out.write('      %+.1f s %s\n' % (t - now, x.strip()))
    threading.Thread(target=follow, daemon=True).start()
    while time.time() < end:
        try:
            s = open(base + 'syscall').read().split(); f = open(base + 'stat').read().rsplit(')', 1)[1].split(); q = open(base + 'schedstat').read().split()
        except OSError: break
        ring.append((time.time(), int(s[0]) if s and s[0].lstrip('-').isdigit() else None, int(f[11]), int(f[12]), int(q[1]), int(f[9]))); time.sleep(.1)
    log.terminate(); out.write('=== %s end\n' % time.strftime('%FT%TZ', time.gmtime()))


if __name__ == '__main__': main()
