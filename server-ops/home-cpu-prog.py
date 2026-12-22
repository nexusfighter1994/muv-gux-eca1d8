"""home-cpu-prog.py [seconds=40] [--anim] (2026-12-21, Home PC; --anim = animation work split by process type): CPU threads per kind of work, short processes included.
One NtQuerySystemInformation snapshot every 0.15 s (Get-Process loops miss most of it); command lines are read once per
process (NtQueryInformationProcess). Prints threads in use (24 = full)."""
import collections, ctypes, re, sys, time
ANIM = '--anim' in sys.argv
if ANIM: sys.argv.remove('--anim')
T = float(sys.argv[1]) if len(sys.argv) > 1 else 40
nt = ctypes.windll.ntdll; k32 = ctypes.windll.kernel32; k32.OpenProcess.restype = ctypes.c_void_p
buf = ctypes.create_string_buffer(4 << 20); cmd = ctypes.create_string_buffer(70000)
class US(ctypes.Structure): _fields_ = [('Length', ctypes.c_ushort), ('Max', ctypes.c_ushort), ('Buffer', ctypes.c_wchar_p)]
class SPI(ctypes.Structure): _fields_ = [('Next', ctypes.c_ulong), ('Threads', ctypes.c_ulong), ('R1', ctypes.c_longlong * 3), ('Create', ctypes.c_longlong), ('User', ctypes.c_longlong), ('Kernel', ctypes.c_longlong), ('Name', US), ('Prio', ctypes.c_long), ('Pid', ctypes.c_void_p), ('Parent', ctypes.c_void_p)]
def snap():
    n = ctypes.c_ulong()
    if nt.NtQuerySystemInformation(5, buf, len(buf), ctypes.byref(n)): return {}
    out, off = {}, 0
    while True:
        p = SPI.from_buffer(buf, off); out[(p.Pid or 0, p.Create)] = (p.User + p.Kernel, p.Name.Buffer or 'Idle')
        if not p.Next: return out
        off += p.Next
RULES = [('vfmo-job|alpha-shrink|hyperframes', 'Animation'), ('scene_worker', 'Szenen python'), ('camera_worker', 'Kamera python'), ('map-offload|motion-offload', 'Grafik node'), ('blackdetect', 'ffmpeg Schwarzbild'), ('h264_nvenc', 'ffmpeg NVENC'), ('drawtext', 'ffmpeg Credit x264'), ('prores', 'ffmpeg Alpha'),
         ('libx264', 'ffmpeg x264'), ('ffmpeg|ffprobe', 'ffmpeg/ffprobe sonst'), ('ocr', 'OCR'), ('siglip', 'SigLIP'), ('pc_ffmpeg_worker', 'Home-Worker'), ('forge-nas', 'forge-nas'), ('ssh.exe', 'ssh'), ('warp', 'WARP')]
kind, use, count, last, t0 = {}, collections.Counter(), collections.Counter(), {}, time.time()
def label(pid, name):
    text = ''; h = k32.OpenProcess(0x1000, False, pid)
    if h:
        n = ctypes.c_ulong()
        if nt.NtQueryInformationProcess(ctypes.c_void_p(h), 60, cmd, len(cmd), ctypes.byref(n)) == 0: text = US.from_buffer(cmd).Buffer or ''
        k32.CloseHandle(ctypes.c_void_p(h))
    full = name + ' ' + text
    if ANIM and re.search('vfmo-job|alpha-shrink|hyperframes', full, re.I):
        t = re.search(r'--type=([\w-]+)', text); g = re.search(r'--utility-sub-type=([\w.]+)', text)
        return 'Anim ' + name + ' ' + (g[1].split('.')[-1] if g else t[1] if t else ('main' if 'chrome' in name.lower() else re.sub(r'.*[\\/]', '', text)[:30]))
    for rx, l in RULES:
        if re.search(rx, full, re.I): return l
    return name
first = snap()
while time.time() - t0 < T:
    time.sleep(0.15); now = snap()
    for k, (cpu, name) in now.items():
        if k[0] == 0: continue
        new = k not in kind
        if new: kind[k] = None
        before = last.get(k, first.get(k, (0, ''))[0]); d = cpu - before; last[k] = cpu
        if d > 0:
            if kind[k] is None: kind[k] = label(k[0], name); count[kind[k]] += 1
            use[kind[k]] += d
el = time.time() - t0; tot = sum(use.values()) / 1e7 / el
print('gesamt %.1f von 24 Threads' % tot)
for l, v in use.most_common(18): print('  %5.2f  %-24s %d Prozesse' % (v / 1e7 / el, l, count[l]))
