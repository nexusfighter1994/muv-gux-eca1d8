#!/usr/bin/env python3
"""syscall-watch.py [minutes] (2026-12-22): which file operation stops the API's main thread, without touching the API.
A CPU profile (rp/cpustall.mjs) stops the API itself for 2-3 s each time it is read out. This only reads /proc 10 times a second:
the main thread's current system call, its file (path argument or open file) and where the kernel waits. Every stretch of 0.7 s or more in
one and the same call goes to /var/log/vf-syscall-stalls.log. epoll_wait (idle) and running code are not stalls."""
import os, re, subprocess, sys, time
NAMES = {0: 'read', 1: 'write', 3: 'close', 17: 'pread', 18: 'pwrite', 72: 'fcntl', 74: 'fsync', 75: 'fdatasync', 76: 'truncate', 77: 'ftruncate', 82: 'rename', 84: 'rmdir',
         87: 'unlink', 257: 'openat', 263: 'unlinkat', 264: 'renameat', 285: 'fallocate', 316: 'renameat2', 326: 'copy_file_range', 40: 'sendfile', 2: 'open', 4: 'stat', 332: 'statx',
         262: 'newfstatat', 217: 'getdents', 202: 'futex', 28: 'madvise', 11: 'munmap', 9: 'mmap', 230: 'nanosleep', 35: 'nanosleep', 61: 'wait4', 56: 'clone', 57: 'fork', 435: 'clone3', 59: 'execve'}
IDLE = {232, 281, 441}   # epoll_wait, epoll_pwait, epoll_pwait2
PATH1, PATH2, FD = {2, 4, 76, 82, 84, 87}, {257, 262, 263, 264, 316, 332}, {0, 1, 3, 17, 18, 72, 74, 75, 77, 285, 217}
LOG = '/var/log/vf-syscall-stalls.log'


def api():
    cid = subprocess.run(['docker', 'inspect', '-f', '{{.Id}}', 'aufsetzen-vidforge'], capture_output=True, text=True).stdout.strip()
    for p in subprocess.run(['pgrep', '-f', r'dist/index\.mjs'], capture_output=True, text=True).stdout.split():
        try:
            if cid in open('/proc/%s/cgroup' % p).read() and os.readlink('/proc/%s/exe' % p).split('/')[-1].startswith('node'): return p
        except OSError: pass


def text(mem, addr):
    try: mem.seek(addr); return mem.read(300).split(b'\0')[0].decode(errors='replace')
    except (OSError, ValueError, OverflowError): return '?'


def main():
    pid = api(); base = '/proc/%s/task/%s/' % (pid, pid); mem = open('/proc/%s/mem' % pid, 'rb', 0); end = time.time() + 60 * float(sys.argv[1] if len(sys.argv) > 1 else 50)
    out = open(LOG, 'a', 1); out.write('=== %s start pid %s\n' % (time.strftime('%FT%TZ', time.gmtime()), pid)); last, since, seen = None, 0, {}
    while time.time() < end:
        now = time.time()
        try: raw = open(base + 'syscall').read().split()
        except OSError: break
        nr = int(raw[0]) if raw and raw[0].lstrip('-').isdigit() else None
        key = None if nr is None or nr in IDLE or nr < 0 else tuple(raw[:4])
        if key != last:
            if last and now - since >= .7:
                a = [int(x, 16) for x in last[1:]]; n = int(last[0])
                what = seen.get('path') or ''
                out.write('%s %5.1f s %-10s %s | %s\n' % (time.strftime('%TZ', time.gmtime(since)), now - since, NAMES.get(n, n), what, seen.get('wait', '')))
            last, since, seen = key, now, {}
        if key and 'path' not in seen:
            n, a = nr, [int(x, 16) for x in raw[1:4]]
            if n in PATH1: seen['path'] = text(mem, a[0])
            elif n in PATH2: seen['path'] = text(mem, a[1])
            elif n in FD:
                try: seen['path'] = os.readlink('/proc/%s/fd/%d' % (pid, a[0]))
                except OSError: seen['path'] = 'fd %d' % a[0]
            else: seen['path'] = ''
        if key and now - since > .4 and 'wait' not in seen:
            try: seen['wait'] = ' < '.join(re.sub(r'\[<0>\] |\+0x.*', '', l).strip() for l in open(base + 'stack').read().splitlines()[:9])
            except OSError: seen['wait'] = '?'
        time.sleep(.1)
    out.write('=== %s end\n' % time.strftime('%FT%TZ', time.gmtime()))


if __name__ == '__main__': main()
