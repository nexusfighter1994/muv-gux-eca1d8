# Linux only: python3 test_segment_guard.py <vf-segment-guard.py>
import importlib.util, json, os, subprocess, sys, tempfile, time
spec = importlib.util.spec_from_file_location('guard', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
tmp = tempfile.mkdtemp(); g.LOG, g.STATE = tmp + '/log', tmp + '/state'; sys.argv = ['x']; real_sleep = time.sleep; g.time.sleep = lambda s: real_sleep(min(s, .1))
def start(cmd):
    p = subprocess.Popen(cmd); real_sleep(.3); return p
def run(p, n, answer):
    g.timeouts = lambda: n; g.probe = lambda pid, seconds=0: answer
    g.engine = lambda: p.pid if p.poll() is None else 4242424
    g.main(); real_sleep(.2); return p.poll()
a = start(['sleep', '60'])
assert run(a, 2, None) is None, 'too few timeouts'
assert run(a, 9, 20.5) is None and 'left alone' in open(g.LOG).read(), 'engine answers'
assert run(a, 9, None) == -15, 'hung engine is ended'
b = start(['sleep', '60']); assert run(b, 9, None) is None, 'only one restart per pause'
json.dump({'at': 0}, open(g.STATE, 'w'))
c = start(['bash', '-c', 'trap "" TERM; while true; do sleep .05; done']); assert run(c, 9, None) == -9, 'KILL when TERM is ignored'
b.kill(); print('segment guard ok')
