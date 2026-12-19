#!/usr/bin/env python3
"""Re-push VidForge's proxy pool (and optionally the search concurrency) to the image-search engine, exactly like the
server's own sync (POST /internal/proxies/sync with the active rows of vidforge.db proxies). Needed after the engine
gets a fresh DB (23.11. and 01.12.2026): the server only re-syncs on a proxy change or a health transition it noticed.
The internal token is read from the engine process environment and never printed.
Usage: search-resync.py [--concurrency N]"""
import json, os, re, sqlite3, subprocess, sys, urllib.request

V = '/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data'
# The search app is the uvicorn :8093 process inside the vidforge container (ClipVault runs similar ones).
CID = subprocess.run(['docker', 'inspect', '-f', '{{.Id}}', 'aufsetzen-vidforge'], capture_output=True, text=True).stdout.strip()
if len(CID) < 12:
    sys.exit('container id not found')
pid = None
for p in subprocess.run(['pgrep', '-f', 'uvicorn app.main:app --host 127.0.0.1 --port 8093'], capture_output=True, text=True).stdout.split():
    try:
        if CID in open(f'/proc/{p}/cgroup').read():
            pid = p
    except OSError:
        pass
if not pid:
    sys.exit('engine pid not found')
env = dict(kv.split('=', 1) for kv in open(f'/proc/{pid}/environ', 'rb').read().decode(errors='replace').split('\0') if '=' in kv)
token = env.get('VIDFORGE_INTERNAL_TOKEN', '').strip()
if not token:
    sys.exit('no internal token in the engine environment')
db = sqlite3.connect(f'file:{V}/vidforge.db?mode=ro', uri=True, timeout=30)
proxies = [{'id': r[0], 'label': r[1] or None, 'url': r[2]} for r in db.execute('SELECT id, label, url FROM proxies WHERE active = 1 ORDER BY created_at ASC')]
print('engine pid', pid, '| active proxies in vidforge.db:', len(proxies))
conc = None
if '--concurrency' in sys.argv:
    conc = int(sys.argv[sys.argv.index('--concurrency') + 1])
# run the HTTP calls inside the container's network namespace (the engine listens on its loopback)
child = r'''
import json, os, sys, urllib.request
tok = os.environ.pop("VF_T")
def call(method, path, body):
    req = urllib.request.Request("http://127.0.0.1:8093" + path, data=json.dumps(body).encode(), method=method,
                                 headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, r.read()[:400].decode(errors="replace")
data = json.loads(sys.stdin.read())
s, b = call("POST", "/internal/proxies/sync", {"proxies": data["proxies"]})
print("sync", s, b)
if data.get("concurrency"):
    s, b = call("PUT", "/internal/concurrency", {"concurrency": data["concurrency"]})
    print("concurrency", s, b)
'''
r = subprocess.run(['nsenter', '-t', pid, '-n', sys.executable, '-I', '-c', child], input=json.dumps({'proxies': proxies, 'concurrency': conc}),
                   capture_output=True, text=True, env={'VF_T': token, 'PATH': '/usr/bin:/bin'}, timeout=120)
out = (r.stdout + r.stderr).replace(token, '[redacted]')
print(out.strip()[:1500])
