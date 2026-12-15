"""Offline regression: run only in a disposable, networkless VidForge test image."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess as sp
import tempfile

ROOT = Path(__file__).resolve().parent
CLI = Path("/app/node_modules/hyperframes/dist/cli.js")
BIN = "/app/node_modules/.bin/hyperframes"
URL = "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"
HTML = """<!doctype html>
<html><head><meta charset="utf-8"><title>Offline timing test</title>
<style>body {margin:0;background:#14191c}#tile{position:absolute;left:40px;top:56px;width:56px;height:56px;background:#ffb443}</style>
<script src="GSAP_URL"></script></head>
<body><main id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="320" data-height="180">
<div id="tile"></div></main>
<script>
window.__timelines = {};
if (typeof gsap === "undefined" || gsap.version !== "3.15.1") throw new Error("vf_missing_expected_gsap");
const tl = gsap.timeline({paused:true});
tl.to("#tile",{x:180,ease:"none",duration:1},0);
window.__timelines["main"] = tl;
</script></body></html>"""


def call(*args, timeout=60):
    return sp.run(args, cwd="/app", user=10001, group=996, extra_groups=[],
                  env={**os.environ, "HOME": "/tmp", "HYPERFRAMES_TELEMETRY_DISABLED": "1",
                       "HYPERFRAMES_BROWSER_PATH": os.environ.get("PRODUCER_HEADLESS_SHELL_PATH", "/usr/bin/chromium"),
                       "HYPERFRAMES_SKIP_SKILLS": "1", "DO_NOT_TRACK": "1"},
                  capture_output=True, timeout=timeout)


def run():
    assert sorted(p.name for p in Path("/sys/class/net").iterdir()) == ["lo"]
    if os.environ.get("VF_DISPOSABLE_GSAP_TEST") != "1":
        raise RuntimeError("Only run on a disposable container")
    with tempfile.TemporaryDirectory() as d:
        wd = Path(d)
        os.chown(wd, 10001, 996)
        project = wd / "project"
        project.mkdir()
        os.chown(project, 10001, 996)

        def validate(url, broken=False):
            body = HTML.replace("GSAP_URL", url)
            if broken:
                body = body.replace("</body>", '<script>throw new Error("vf_negative_control")</script></body>')
            (project / "index.html").write_text(body, encoding="utf-8")
            p = call(BIN, "validate", "--json", str(project))
            try:
                result = json.loads(p.stdout)
            except ValueError:
                print(p.returncode, p.stdout[-300:], p.stderr[-300:])
                raise
            print("validate", url.split("@")[-1], "negative" if broken else "normal",
                  p.returncode, result.get("ok"), str(result.get("errors", ""))[:180], flush=True)
            return p.returncode, result

        mod = runpy.run_path(str(ROOT / "install.py"))
        if "// vf-custom:gsap-local-1" not in CLI.read_text():
            rc, report = validate(URL)
            assert rc and "vf_missing_expected_gsap" in str(report)
            mod["install"](CLI)
        digest = hashlib.sha256(CLI.read_bytes()).hexdigest()
        mod["install"](CLI)
        assert hashlib.sha256(CLI.read_bytes()).hexdigest() == digest
        for anchor in mod["HOOKS"]:
            try:
                mod["patch"](CLI.read_text().replace("async function " + anchor + "(", "async function drift("))
            except ValueError:
                continue
            raise AssertionError("missing anchor accepted: " + anchor)
        rc, report = validate(URL, broken=True)
        assert rc and not report["ok"] and "vf_negative_control" in str(report)
        rc, report = validate(URL.replace("@3/", "@3.12.5/"))
        assert rc and not report["ok"] and "vf_missing_expected_gsap" in str(report)
        rc, report = validate(URL)
        assert rc == 0 and report["ok"]
        mp4 = wd / "clip.mp4"
        result = call(BIN, "render", str(project), "--output", str(mp4),
                      "--fps", "24", "--format", "mp4", "--workers", "1", "--quality", "standard",
                      timeout=85)
        if result.returncode:
            print(result.stdout[-380:], result.stderr[-380:])
            raise AssertionError("render failed")
        video = json.loads(call("ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                "stream=codec_name,width,height,avg_frame_rate,nb_frames",
                                "-of", "json", str(mp4)).stdout)["streams"][0]
        print("render", video, flush=True)
        assert (video["width"], video["height"], video["avg_frame_rate"], int(video["nb_frames"])) == (320, 180, "24/1", 24)
        pixels = call("/usr/bin/ffmpeg", "-v", "error", "-i", str(mp4), "-pix_fmt", "rgb24",
                      "-f", "rawvideo", "-").stdout
        def center(frame):
            row = (frame * 180 + 82) * 320 * 3
            xs = [x for x in range(320) if pixels[row+x*3] > 170]
            assert len(xs) >= 48
            return sum(xs) / len(xs)
        a, b = center(1), center(22)
        assert b - a > 130
        print("moving tile", a, b, "PASS")


if __name__ == "__main__":
    run()
