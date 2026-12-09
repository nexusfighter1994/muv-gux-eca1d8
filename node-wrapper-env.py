#!/usr/bin/env python3
"""vf-custom: the node wrapper gives the API process the settings that so far were only set hot.

2026-11-30. Ten environment values lived only in the running API process (set through the inspector on
28./29.11.) and in docker-compose.apps.yml, where they take effect at the next container RECREATE. An API
restart inside the container would have lost them: the animation lane back to 6 slots, three b-roll
candidates per segment again, the bloom filter back on, HyperFrames without the software-Chromium setup.
This writes them into /usr/local/bin/node as defaults for the API process only (`dist/index.mjs`); a value
that the container environment already carries wins.

Run INSIDE the vidforge container as root. Idempotent. Writes <wrapper>.new first and checks it with
`sh -n` before it replaces the wrapper. Backup: /usr/local/bin/node.before-env-defaults-20261130.
"""
import os
import shutil
import subprocess
import sys

WRAPPER = sys.argv[1] if len(sys.argv) > 1 else "/usr/local/bin/node"
BACKUP = WRAPPER + ".before-env-defaults-20261130"
MARK = "vf-api-env-defaults-v1"
ANCHOR = '  *" dist/index.mjs "*) : "${VF_TRANSITION_BAKE_CONCURRENCY:=4}"; export VF_TRANSITION_BAKE_CONCURRENCY\n'
DEFAULTS = [
    ("VIDFORGE_ANIMATION_SEGMENT_CONCURRENCY", "24"),
    ("VIDFORGE_ANIMATION_STALL_TIMEOUT_MS", "1800000"),
    ("VIDFORGE_CA_FINISH", "0"),
    ("VF_VIDEO_PIPELINE_MAX_DOWNLOADS", "1"),
    ("VIDFORGE_PROGRESS_SNAPSHOT_MIN_MS", "5000"),
    ("VIDFORGE_RENDER_THREADS", "1"),
    ("PRODUCER_BROWSER_GPU_MODE", "software"),
    ("PRODUCER_DISABLE_GPU", "true"),
    ("PRODUCER_HEADLESS_SHELL_PATH", "/app/render/remotion-engine/remotion/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell"),
    ("HYPERFRAMES_FFMPEG_PATH", "/data/runtime/bin/hf-ffmpeg-vps.sh"),
]


def block():
    lines = [
        "    # %s (30.11. Claude): values that were only set hot in the running API and in docker-compose.apps.yml;\n" % MARK,
        "    # an API restart inside the container lost them. Defaults for the API process, the container env wins.\n",
    ]
    for name, value in DEFAULTS:
        lines.append('    : "${%s:=%s}"; export %s\n' % (name, value, name))
    return "".join(lines)


def main():
    text = open(WRAPPER, encoding="utf-8").read()
    if MARK in text:
        print("unchanged")
        return
    if text.count(ANCHOR) != 1:
        raise SystemExit("anchor line not found exactly once")
    new_text = text.replace(ANCHOR, ANCHOR + block())
    candidate = WRAPPER + ".new"
    with open(candidate, "w", encoding="utf-8") as handle:
        handle.write(new_text)
    stat = os.stat(WRAPPER)
    os.chmod(candidate, stat.st_mode & 0o777)
    os.chown(candidate, stat.st_uid, stat.st_gid)
    check = subprocess.run(["sh", "-n", candidate], capture_output=True, text=True)
    if check.returncode != 0:
        os.remove(candidate)
        raise SystemExit("syntax check failed: " + check.stderr.strip()[:200])
    if not os.path.exists(BACKUP):
        shutil.copy2(WRAPPER, BACKUP)
    os.replace(candidate, WRAPPER)
    print("patched, %d defaults" % len(DEFAULTS))


if __name__ == "__main__":
    main()
