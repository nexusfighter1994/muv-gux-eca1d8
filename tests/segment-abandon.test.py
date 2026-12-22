"""Runs a copy of the SigLIP engine (fake models, slow cut-out) and gives up on requests the way the app does.
usage: segment-abandon.test.py <engines/siglip> <empty work dir>   (python of the container: uvicorn, fastapi)"""
import base64, http.client, io, json, os, runpy, shutil, socket, subprocess, sys, threading, time
from pathlib import Path

ENGINE, WORK = Path(sys.argv[1]), Path(sys.argv[2])
INSTALL = runpy.run_path(str(Path(__file__).resolve().parent.parent / 'segment-abandon-install.py'))
STARTER = '''
import sys, time
sys.path.insert(0, sys.argv[1])
import uvicorn
from app.config import Settings
from app.main import create_app
from app.model import FakeModel
from app.segment import FakeSegmenter
class Slow(FakeSegmenter):
    def segment(self, image, box, max_side):
        open(sys.argv[2] + "/computed", "a").write("%d\\n" % round(box[2] * 1000)); time.sleep(1.0)
        return super().segment(image, box, max_side)
s = Settings(internal_token="t", data_dir=sys.argv[2], database_path=sys.argv[2] + "/s.db", fake_mode=True)
uvicorn.run(create_app(settings_loader=lambda: s, model_factory=FakeModel, segment_factory=Slow), host="127.0.0.1", port=int(sys.argv[3]), log_level="warning")
'''
bad = []


def check(name, ok, info=''):
    print(('ok   ' if ok else 'FAIL ') + name, info); ok or bad.append(name)


def run(tree, work, port):
    """6 cut-outs: 1 stays, 4 give up after 0.4 s, 1 comes last and stays. Returns what was computed, the two answers, and the health time."""
    from PIL import Image
    work.mkdir(parents=True); (work / 'start.py').write_text(STARTER)
    buf = io.BytesIO(); Image.new('RGB', (64, 64), (200, 30, 30)).save(buf, 'PNG')
    picture = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
    env = {k: v for k, v in os.environ.items() if not k.startswith(('VIDFORGE_', 'VF_'))}; env['VIDFORGE_SIGLIP_FAKE'] = '1'
    env['PYTHONPATH'] = str(ENGINE)  # helper modules beside app/; the copy under test is put in front of it
    server = subprocess.Popen([sys.executable, str(work / 'start.py'), str(tree), str(work), str(port)], cwd=str(work), env=env)
    try:
        for _ in range(120):
            try: socket.create_connection(('127.0.0.1', port), 1).close(); break
            except OSError: time.sleep(.25)
        out = {}

        def ask(n, timeout):
            c = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
            try:
                c.request('POST', '/segment', json.dumps({'image': picture, 'box': [.1, .1, n / 1000, .9]}), {'Authorization': 'Bearer t', 'Content-Type': 'application/json'})
                r = c.getresponse(); out[n] = (r.status, json.loads(r.read()), time.time())
            except OSError: out[n] = ('gone', None, time.time())
            finally: c.close()
        began = time.time(); jobs = []
        for n, limit in ((900, 30), (801, .4), (802, .4), (803, .4), (804, .4), (901, 30)):
            jobs.append(threading.Thread(target=ask, args=(n, limit))); jobs[-1].start(); time.sleep(.05)
        for j in jobs: j.join()
        took = out[901][2] - began
        c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
        c.request('POST', '/segment', json.dumps({'image': 'nonsense', 'box': [.1, .1, .5, .9]}), {'Authorization': 'Bearer t', 'Content-Type': 'application/json'})
        wrong = c.getresponse().status; c.close()
        time.sleep(4.5)
        return [int(x) for x in (work / 'computed').read_text().split()], out, took, wrong
    finally:
        server.terminate(); server.wait(20)


WORK.mkdir(parents=True, exist_ok=True)
for name in ('old', 'new'): shutil.copytree(ENGINE / 'app', WORK / name / 'app')
if INSTALL['MARK'] in (WORK / 'old/app/api.py').read_text(): INSTALL['patch_tree'](WORK / 'old/app', True)
INSTALL['patch_tree'](WORK / 'new/app')
check('second run changes nothing', INSTALL['patch_tree'](WORK / 'new/app') is False)
shutil.copytree(WORK / 'new', WORK / 'back'); INSTALL['patch_tree'](WORK / 'back/app', True)
check('undo gives the old files', all((WORK / 'back/app' / f).read_bytes() == (WORK / 'old/app' / f).read_bytes() for f in ('api.py', 'segment.py')))
done, out, took, wrong = run(WORK / 'old', WORK / 'run-old', 18611)
check('before: abandoned ones were computed', len(done) == 6, '%s, last live answer after %.1f s' % (done, took))
done, out, took, wrong = run(WORK / 'new', WORK / 'run-new', 18612)
check('abandoned ones are not computed', done == [900, 901], str(done))
check('live ones are answered', out[900][0] == out[901][0] == 200, '%s %s' % (out[900][0], out[901][0]))
check('mask as before', out[900][1]['score'] == .95 and len(out[900][1]['mask_png']) > 50)
check('the last live one no longer waits for dead ones', took < 3.2, '%.1f s' % took)
check('a wrong picture is still a 400', wrong == 400, str(wrong))
print('ALL OK' if not bad else 'FAILED: ' + ', '.join(bad)); sys.exit(1 if bad else 0)
