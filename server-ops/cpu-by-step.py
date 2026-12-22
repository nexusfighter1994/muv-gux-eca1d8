"""cpu-by-step.py [seconds=45] (2026-12-21): which work step uses the server CPU, short processes included.
Reads /proc every 0.4 s and keeps the last CPU time seen per process (own time only, children are counted themselves).
Never prints command lines (they can hold keys or proxy addresses), only step names."""
import collections, os, re, sys, time

SECS = float(sys.argv[1]) if len(sys.argv) > 1 else 45
HZ = os.sysconf("SC_CLK_TCK")
CONT = {}
for l in os.popen("docker ps --no-trunc --format '{{.ID}} {{.Names}}'"):
    i, n = l.split(); CONT[i[:12]] = n.replace("aufsetzen-", "")


def ff(c):
    a = c.split(" ")
    out = a[-1] if a[-1] else (a[-2] if len(a) > 1 else "")
    if "gop-splice" in c: k = "GOP splice"
    elif "prores" in c: k = "prores (animation alpha)"
    elif "blackdetect" in c or "black-lead" in c: k = "black check"
    elif "cropdetect" in c or "signalstats" in c: k = "bar/picture check"
    elif "loudnorm" in c or "volumedetect" in c or "ebur128" in c: k = "loudness"
    elif " -vn " in c or re.search(r"\.(wav|mp3|flac|m4a|aac)$", out): k = "audio only"
    elif "scdet" in c or "select='gt(scene" in c or "select=gt(scene" in c: k = "scene detection"
    elif out in ("-", "null") or " -f null" in c: k = "analysis (no file)"
    elif re.search(r"\.(jpg|jpeg|png|webp)$", out) or "image2" in c: k = "frames/pictures"
    elif "libx264" in c:
        fc = "-filter_complex" in c and "-filter_complex_threads" not in c.replace("-filter_complex ", "")
        k = "x264 " + ("filter_complex" if " -filter_complex " in c else "filter" if " -vf " in c or " -filter:v " in c else "trim")
    elif "-c copy" in c or "-c:v copy" in c: k = "copy/join"
    else: k = "other"
    return "ffmpeg " + k


def step(pid):
    try:
        c = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode("utf8", "replace").strip()
        cg = open(f"/proc/{pid}/cgroup").read()
        comm = open(f"/proc/{pid}/comm").read().strip()
    except OSError:
        return None
    m = re.search(r"docker[-/]([0-9a-f]{12})", cg); box = CONT.get(m.group(1), "?") if m else "host"
    if not c: return box + " | kernel"
    b = c.split(" ")[0].rsplit("/", 1)[-1]
    if b.startswith("ffmpeg"): s = ff(c)
    elif b.startswith("ffprobe"): s = "ffprobe"
    elif "chrome" in b or "chrome" in comm: s = "chrome"
    elif "dist/index.mjs" in c: s = "API"
    elif b.startswith("python") or b == "uvicorn":
        m = re.search(r"([\w-]+\.py)(?: (\w+))?", c) or re.search(r"-m ([\w.]+)", c)
        s = "python " + (m.group(0) if m else "(stdin)")
        if "yt-dlp" in c: s = "python yt-dlp"
        if "app.main:app" in c: s = "image search app"
        if "searx" in c or "granian" in c: s = "searxng"
    elif b.startswith("node"):
        m = re.search(r"([\w-]+\.(?:mjs|cjs|js))", c); s = "node " + (m.group(1) if m else "")
    else: s = b[:24]
    return box + " | " + s


first, last, names, start = {}, {}, {}, time.time()
boot0 = True
while time.time() - start < SECS:
    for p in os.listdir("/proc"):
        if not p.isdigit(): continue
        try: st = open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()
        except OSError: continue
        key = (p, st[19]); cpu = int(st[11]) + int(st[12])
        if key not in first: first[key] = cpu if boot0 else 0
        last[key] = cpu
        n = names.get(key)
        if n is None or n.endswith(("| sh", "| bash", "| node.real", "| nice")):
            n = step(p)
            if n: names[key] = n
    boot0 = False
    time.sleep(0.4)
dt = time.time() - start
g, cnt = collections.Counter(), collections.Counter()
for k, v in last.items():
    n = names.get(k, "? | ?"); g[n] += (v - first[k]) / HZ / dt; cnt[n] += 1
tot = sum(g.values())
print("%.0f s, %.1f of %d cores seen" % (dt, tot, os.cpu_count()))
box = collections.Counter()
for n, v in g.items(): box[n.split(" | ")[0]] += v
print("containers:", ", ".join("%s %.1f" % x for x in box.most_common(6)))
for n, v in g.most_common(24): print("%5.2f cores %5d proc  %s" % (v, cnt[n], n))
