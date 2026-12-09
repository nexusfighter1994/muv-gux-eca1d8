#!/usr/bin/env python3
"""Home-side test: shrink real oversized ProRes 4444 alpha results with the Home ffmpeg and compare with the originals.
Usage: alpha-shrink-home-test.py <sample dir> [variant filter]"""
import json, os, re, subprocess, sys, time
REL = "E:/VidForgeHomeBoost/graphics-releases/20261019-quarantine-g12/bin"
FFMPEG, FFPROBE = REL + "/ffmpeg.exe", REL + "/ffprobe.exe"
LOW = 0x00004000  # BELOW_NORMAL_PRIORITY_CLASS
TARGET = 116 * 1024 * 1024
src_dir = sys.argv[1]; only = sys.argv[2] if len(sys.argv) > 2 else ""

def run(args):
    t0 = time.time(); r = subprocess.run(args, capture_output=True, text=True, creationflags=LOW); return r, time.time() - t0

def probe(path):
    r, _ = run([FFPROBE, "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", path])
    d = json.loads(r.stdout or "{}"); v = (d.get("streams") or [{}])[0]
    return {"codec": v.get("codec_name"), "profile": v.get("profile"), "tag": v.get("codec_tag_string"), "pix": v.get("pix_fmt"), "tb": v.get("time_base"),
            "fps": v.get("avg_frame_rate"), "rfps": v.get("r_frame_rate"), "frames": int(v.get("nb_read_frames") or 0), "dur": float(v.get("duration") or 0),
            "brand": ((d.get("format") or {}).get("tags") or {}).get("major_brand", "").strip(), "size": os.path.getsize(path)}

def metric(a, b, graph):
    r, _ = run([FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "info", "-threads", "3", "-i", a, "-threads", "3", "-i", b, "-filter_complex", graph, "-f", "null", "-"])
    p = re.search(r"PSNR .*?average:([0-9.inf]+)", r.stderr); s = re.search(r"SSIM .*?All:([0-9.]+)", r.stderr)
    return (p.group(1) if p else "?", s.group(1) if s else "?")

ALPHA = "[0:v]alphaextract,split[a0][b0];[1:v]alphaextract,split[a1][b1];[a0][a1]psnr[p];[p]nullsink;[b0][b1]ssim"
SEEN = ("color=c=0x808080:s=1920x1080:r=24[g0];color=c=0x808080:s=1920x1080:r=24[g1];[g0][0:v]overlay=shortest=1:format=yuv444[o0];"
        "[g1][1:v]overlay=shortest=1:format=yuv444[o1];[o0]split[o0a][o0b];[o1]split[o1a][o1b];[o0a][o1a]psnr[p];[p]nullsink;[o0b][o1b]ssim")
for name in sorted(f for f in os.listdir(src_dir) if f.endswith(".mov") and f.startswith("sample-")):
    src = os.path.join(src_dir, name); info = probe(src); frames = info["frames"]
    print("\n== %s | %.0f MB | %d frames %.2f s | %s %s %s %s tb %s brand %s" % (name, info["size"] / 1048576, frames, info["dur"], info["codec"], info["profile"], info["tag"], info["pix"], info["tb"], info["brand"]), flush=True)
    fit = int(TARGET * 8 / (frames * 8160))
    base = ["-c:v", "prores_ks", "-profile:v", "4444", "-vendor", "apl0", "-pix_fmt", "yuva444p10le"]
    variants = [("alpha8", base + ["-alpha_bits", "8"]), ("alpha8+fit%d" % fit, base + ["-alpha_bits", "8", "-bits_per_mb", str(fit)]),
                ("alpha8+fit%d" % int(fit * 0.7), base + ["-alpha_bits", "8", "-bits_per_mb", str(int(fit * 0.7))]),
                ("alpha16+fit%d" % fit, base + ["-bits_per_mb", str(fit)])]
    for label, args in variants:
        if only and only not in label: continue
        dst = os.path.join(src_dir, "variant.mov")
        r, secs = run([FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-threads", "3", "-i", src, "-map", "0:v:0", "-an", "-sn", "-dn", "-r", "24"] + args + ["-video_track_timescale", "12288", "-threads", "3", dst])
        if r.returncode != 0: print("   %-18s FAILED %s" % (label, r.stderr.strip()[-200:]), flush=True); continue
        p = probe(dst)
        same = all(p[k] == info[k] for k in ("codec", "profile", "tag", "pix", "tb", "fps", "rfps", "frames", "brand")) and abs(p["dur"] - info["dur"]) < 0.002
        a = metric(src, dst, ALPHA); s = metric(src, dst, SEEN)
        print("   %-18s %6.1f MB (%3.0f %%) encode %5.1f s | contract %s | alpha psnr %s ssim %s | seen psnr %s ssim %s" % (
            label, p["size"] / 1048576, 100.0 * p["size"] / info["size"], secs, "ok" if same else "DIFF " + json.dumps(p)[:140], a[0], a[1], s[0], s[1]), flush=True)
        os.remove(dst)
