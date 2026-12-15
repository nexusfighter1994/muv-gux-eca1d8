"""Lean scene detection against the stock module: same shots or the same error on every file. usage: test_scenes_lean.py <stock.py> <new.py> <dir with clips>"""
import glob, importlib.util, os, subprocess, sys, threading, time, logging
from pathlib import Path
logging.disable(logging.CRITICAL)
def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path); m = importlib.util.module_from_spec(spec); sys.modules[name] = m; spec.loader.exec_module(m); return m
import scenedetect.detectors.content_detector as cd
stock_distance = cd._mean_pixel_distance
old, new = load(sys.argv[1], 'scenes_old'), load(sys.argv[2], 'scenes_new'); D = sys.argv[3]; E = D + '/edge'; os.makedirs(E, exist_ok=True)
def ff(*a): subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', *a], check=False)
src = sorted(glob.glob(D + '/v*.bin'))
if not os.path.exists(E + '/vfr.mkv'):
    ff('-i', src[2], '-t', '20', '-vf', "select='not(mod(n,3))+gt(mod(n,100),50)'", '-fps_mode', 'vfr', '-an', E + '/vfr.mkv')
    ff('-i', src[2], '-t', '8', '-c:v', 'libvpx-vp9', '-b:v', '200k', '-cpu-used', '8', '-an', E + '/vp9.webm')
    ff('-i', src[3], '-t', '10', '-c', 'copy', '-display_rotation', '90', E + '/copy.mp4'); ff('-display_rotation', '90', '-i', src[3], '-t', '8', '-c', 'copy', E + '/rotated.mp4')
    ff('-i', src[2], '-frames:v', '1', E + '/one.mp4'); ff('-i', src[2], '-frames:v', '2', E + '/two.mp4'); ff('-f', 'lavfi', '-i', 'sine=d=3', E + '/audio.mp4')
    ff('-f', 'lavfi', '-i', 'testsrc2=s=128x96:d=6:r=25', E + '/tiny.mp4'); ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=4:r=30', E + '/full.mp4')
    b = open(src[3], 'rb').read(); open(E + '/cut.mp4', 'wb').write(b[:len(b) * 2 // 3]); open(E + '/empty.mp4', 'wb').close(); open(E + '/junk.mp4', 'wb').write(os.urandom(200000))
    broken = bytearray(open(src[7], 'rb').read())
    for i in range(len(broken) // 3, len(broken) // 2, 5000): broken[i:i + 40] = os.urandom(40)
    open(E + '/broken.mp4', 'wb').write(bytes(broken))
def run(m, f, lo, hi, th, fb):
    cd._mean_pixel_distance = stock_distance; c = time.process_time(); t = time.perf_counter()
    try: r = repr(m.detect_video_scenes(Path(f), lo, hi, th, fb)).replace('scenes_new', 'scenes_old')
    except Exception as e: r = 'FEHLER ' + type(e).__name__ + ' ' + str(e)[:80]
    return r, time.process_time() - c, time.perf_counter() - t
bad = n = 0; C = [0, 0]; W = [0, 0]
for f in src + sorted(glob.glob(E + '/*')):
    edge = '/edge/' in f
    for cfg in (((.5, 8., 27., None), (None, None, 12., 3.)) if edge else ((.5, 8., 27., None),)):
        a, b = run(old, f, *cfg), run(new, f, *cfg); n += 1; ok = a[0] == b[0]; bad += not ok
        if not edge: C[0] += a[1]; C[1] += b[1]; W[0] += a[2]; W[1] += b[2]
        print('gleich' if ok else 'ANDERS', os.path.basename(f), 'Szenen', a[0].count('DetectedShot('), 'CPU %.2f -> %.2f s' % (a[1], b[1]), (a[0][:90] if 'FEHLER' in a[0] else ''), '' if ok else '\n   alt ' + a[0][:300] + '\n   neu ' + b[0][:300], flush=True)
ev = threading.Event(); threading.Timer(.3, ev.set).start(); t = time.perf_counter(); new.detect_video_scenes(Path(src[0]), .5, 8., 27., None, ev); print('Abbruch nach %.1f s' % (time.perf_counter() - t))
print('ERGEBNIS: %d Vergleiche, %d Abweichungen | CPU %.1f -> %.1f s (%.0f %% weniger) | Wanduhr %.1f -> %.1f s' % (n, bad, C[0], C[1], 100 - 100 * C[1] / C[0], W[0], W[1]))
