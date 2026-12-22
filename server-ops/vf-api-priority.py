#!/usr/bin/env python3
"""vf-api-priority v25 (2026-11-30): the rules of v24 (vf-api-priority.sh.v24), unchanged, in one process.

v24 was a shell loop that started about ten ps/pgrep/awk processes per second: measured 0.30-0.33 cores (mostly
system time, 9-10 % of the machine's system time) and at least 19 process starts per second. This version reads
/proc once per second itself and sets nice values with setpriority(); the rules, their order and the log lines are
the same. Why each rule exists is written in vf-api-priority.sh.v24 (v1-v24 notes).

  vf-api-priority.py                  run (as the unit vf-api-priority does through vf-api-priority.sh)
  vf-api-priority.py --dry [seconds]  change nothing; print what would be changed in three passes in a row
  vf-api-priority.py --classify       read command lines from stdin ("comm<TAB>cmdline"), print the target nice

Rules, in this order (VidForge container only, unless noted):
  R0 autogroup of the API process gets nice AG (without effect since the container has a cpu cgroup; kept)
  R1 API threads: main thread nice MAIN, all other threads nice HELPER
  R2 processes in the API's session that are not at CHILD: Home CLIs -> CLI, ffmpeg/ffprobe by their command line,
     everything else -> CHILD
  R3 ffmpeg/ffprobe at CHILD in the API session or started by spawn-helper.cjs: classified once
  R4 Home CLIs born at CHILD are raised once to CLI; ffmpeg/ffprobe they start at CLI go back to CHILD
  R5 any other process at MAIN (children forked by the API main thread) -> API
  R6 audio-only ffmpeg of the FFlow workers at nice 0 -> FINAL (once per process); v25f: also the whole-video CTA re-encode
  R7 Home pool workers (any container, as in v24) -> SHUTTLE; ffmpeg they start at SHUTTLE -> 0
  R8 a "hyperframes render" or "hyperframes validate" process and every process below it (browser, encoder) above
     ANIM -> ANIM
     (v25b, 2026-12-01: the browser is "chrome-headless" now; the old check for "chromium" never matched, so
     animation renders ran at CHILD 5 instead of ANIM; owner: "20 % mehr Prioritaet auf Animationen")
"""
import os
import re
import subprocess
import sys
import time

VERSION = "v25h"


def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


AG = env_int("VF_API_AG_NICE", -5)
API = env_int("VF_API_NICE", -10)
MAIN = env_int("VF_API_MAIN_NICE", -20)
HELPER = env_int("VF_API_HELPER_NICE", -20)
CHILD = env_int("VF_API_CHILD_NICE", 5)
AUDIO = env_int("VF_API_AUDIO_NICE", -5)
FINAL = env_int("VF_API_FINAL_NICE", -15)
ANIM = env_int("VF_API_ANIM_NICE", -5)
CLI = env_int("VF_API_CLI_NICE", -10)
WORKER = env_int("VF_WORKER_NICE", -6)  # not -5: that is ANIM/AUDIO, R10b must recognise what a child inherited
SHUTTLE = env_int("VF_SHUTTLE_NICE", -15)  # v25d 2026-12-02 (owner: "Ja home pc soll wieder arbeit bekommen"): the Home pool
# workers waited 73-89 % of their CPU demand at nice -10 (server CPU pressure 78 %), the Home PC sat at 3 % CPU with all slots "full".
LOG = os.environ.get("VF_API_PRIORITY_LOG", "/var/log/vf-api-priority.log")
# v25e 2026-12-19: OOM guard. Two global kernel OOMs on 18.12. (19:36Z killed the API = unplanned restart, 23:55Z
# killed a search python); the memory came from ClipVault download encoders (~1.1 GB each, container peak 17.5 GB).
# The API main process gets oom_score_adj OOM_API so the kernel picks another victim; children inherit the value
# at fork, so every other process of the VidForge container seen with it is put back to 0 once. Off: touch OOM_OFF (then set the API's
# /proc/<pid>/oom_score_adj back to 0 by hand).
OOM_API = env_int("VF_API_OOM_ADJ", -900)
OOM_OFF = "/opt/aufsetzen/claude-watch/vf-api-oomguard.off"
CONTAINER = "aufsetzen-vidforge"

RX_API = re.compile(r"node(\.real)? (--[^ ]+ )*dist/index\.mjs")
RX_HELPER = re.compile(r"spawn-helper\.cjs")
RX_CLI = re.compile(r"pc_node_normalize_cli\.py|pc_node_media_cli\.py|pc_scene_graphics_cli\.py")
RX_WORKER = re.compile(r"^python worker\.py")
RX_POOL = re.compile(r"pc_home_pool\.py consume")
# 2026-12-21: FFlow's queue and its API serve every cut and composition several times. At nice 0 redis worked 10 % and WAITED
# 137 % of the time for a CPU, the API 6 % / 86 % (POST /v1/video/fx-transitions ran into its timeout). They need ~0.2 cores.
RX_SERVICE = re.compile(r"redis-server 127\.0\.0\.1:6379|uvicorn src\.main:app .*--port 8091"
                        r"|uvicorn app\.main:app .*--port 8094")  # v25g: subject cut-out (SAM, one thread): 0.3 core at nice 0 = 180 s limit
RX_REMOTION = re.compile(r"/remotion-engine/remotion/render\.mjs")
RX_GEOMAP = re.compile(r"node(\.real)? .*geomap-worker\.mjs")
RX_HF = re.compile(r"hyperframes (render|validate)")  # v25b: the check before each render is on the same path
# 2026-12-21: the daily leaderboard helper starved at nice 5 (1 % of a core, 35-min timeout); without its result the API stands still for 160 s.
CLI_NAMES = ("pc_node_normalize_cli.py", "pc_node_media_cli.py", "pc_scene_graphics_cli.py", "leaderboard-offload-child.cjs", "home-camera-cli.mjs")


def stamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def log(text):
    try:
        with open(LOG, "a") as fh:
            fh.write(stamp() + " " + text + "\n")
    except OSError:
        pass


# ---- command-line rules (same patterns as the shell "case" globs of v24) ---------------------------------------
def in_order(text, *parts):
    """True when the parts occur in this order (shell glob *a*b*c*)."""
    pos = 0
    for part in parts:
        i = text.find(part, pos)
        if i < 0:
            return False
        pos = i + len(part)
    return True


def is_final_mix(cmd):
    # 2026-12-21: "vf-sfx-" = every read of the finished video for the sound effects. vf-sfx-cuts decodes all of it; at CHILD it got
    # 51 cpu-s in 595 s and ran into its 600 s limit (then the effects lose the cut clock) while the video kept its place.
    if any(s in cmd for s in ("/data/music-library/", "/music/bed.", ".music-", "/sfx/", "vf-sfx-", "ebur128", "concat-list.txt",
                              ".safe-list.txt", "/audio/voice.m4a")):
        return True
    if any(s in cmd for s in ("/chunk-fx-", "/chunk-layers-", "/remotion-engine/", "libx264", "h264_nvenc")) or in_order(cmd, "segment_", ".part.mp4"):
        return False
    return cmd.count(" -i ") >= 10


SEG_FILE = "/opt/aufsetzen/claude-watch/vf-segment-nice"
REMOTION_FILE = "/opt/aufsetzen/claude-watch/vf-remotion-nice"
REMOTION = env_int("VF_REMOTION_NICE", 0)
_live = {}


def live_nice(path, default):
    """Live knob: one number (-10..10) in the file, read again every 5 s; missing or broken = default."""
    now = time.time()
    at, value = _live.get(path, (0.0, default))
    if now - at >= 5:
        try:
            with open(path) as fh:
                value = int(fh.read().strip())
            value = value if -10 <= value <= 10 else default
        except (OSError, ValueError):
            value = default
        _live[path] = (now, value)
    return value


def seg_nice():
    """Nice of the short per-segment ffmpeg steps (contact sheets, crop/fit, checks). 2026-12-21: at 5 they needed 28-60 s for a few
    cpu-s and held 14.7 of the 18 server ffmpeg slots all the time."""
    return live_nice(SEG_FILE, CHILD)


def remotion_nice():
    """Nice of the Remotion renders (infographics, text overlays, composites). 2026-12-22: at CHILD a render of ~55 cpu-s ran 231 s and
    the next ones waited 30-50 min; those are the last segments of a video, which keeps its place meanwhile."""
    return live_nice(REMOTION_FILE, REMOTION)


def classify_ff(comm, cmd):
    """Target nice of an ffmpeg/ffprobe process."""
    # 2026-12-21: check of a clip the Home PC just finished (<target>.motion-<id>.part). At CHILD each check took 10-13 s for 2 s
    # of CPU and the clip kept its Home slot meanwhile.
    if ".motion-" in cmd and ".part" in cmd:
        return ANIM
    if comm == "ffprobe":
        if any(s in cmd for s in ("/segments/", "/chunk-fx-", "/chunk-layers-", "/broll/", "/media/", "/sources/")) or in_order(cmd, "segment_", ".part"):
            return seg_nice()
        if "/chunks/chunk_" in cmd or in_order(cmd, "/transition-work/", "chunk-") or in_order(cmd, "/data/projects/", ".mp4"):
            return FINAL
        return seg_nice()
    if is_final_mix(cmd):
        return FINAL
    # v25c (2026-12-01): the safe join of the final assembly re-encodes chunk after chunk with one thread
    # (.../bin/final/.vf-safe-join-*/normalized-N.mov). At CHILD it got ~10 % of a core: b69a69e5 needed 10-15 min per
    # chunk for 217 chunks. It is the last step of a video, so it gets FINAL like the final mix.
    if "/bin/final/.vf-safe-join-" in cmd:
        return FINAL
    if "/remotion-engine/" in cmd:
        return remotion_nice()
    if any(s in cmd for s in ("/chunk-fx-", "/chunk-layers-")) or in_order(cmd, "segment_", ".part.mp4"):
        return seg_nice()
    if in_order(cmd, "/transition-work/", "chunk-", ".mp4"):
        return AUDIO
    if in_order(cmd, "ffmpeg", " -c:v copy ") or in_order(cmd, "ffmpeg", " -c copy "):
        return AUDIO
    if in_order(cmd, "ffmpeg", ".mp4"):
        return seg_nice()
    if in_order(cmd, "ffmpeg", ".mp3") or in_order(cmd, "ffmpeg", ".wav") or in_order(cmd, "ffmpeg", ".m4a") or in_order(cmd, "ffmpeg", " -vn"):
        return AUDIO
    return seg_nice()


def fflow_audio(cmd):
    """R6: None = leave alone, True = audio-only ffmpeg of an FFlow worker."""
    # v25f (2026-12-19): the final assembly's Subscribe CTA falls back to re-encoding the WHOLE video with one libx264 thread
    # ("keyframe-window encode not usable ... re-encoding the whole video instead", input .../media/inputs/cta-clip-*.mov).
    # At nice 0 it got ~25 % of a core: an 18-min video needed ~2 h (owner: "Haengt der oder was tun die"). Last step of a
    # video, so it gets FINAL like the final mix and the safe join.
    if "/media/inputs/cta-clip-" in cmd and in_order(cmd, "ffmpeg", "libx264"):
        return True
    if any(in_order(cmd, "ffmpeg", s) for s in (".mp4", ".mov", ".webm", ".mkv", "libx264", "h264_nvenc")):
        return None
    if any(in_order(cmd, "ffmpeg", s) for s in (".mp3", ".wav", ".m4a", " -vn")):
        return True
    return None


# ---- /proc -----------------------------------------------------------------------------------------------------
class Proc:
    __slots__ = ("pid", "ppid", "sid", "nice", "comm", "start")

    def __init__(self, pid, ppid, sid, nice, comm, start):
        self.pid, self.ppid, self.sid, self.nice, self.comm, self.start = pid, ppid, sid, nice, comm, start


def read_adj(pid):
    try:
        with open("/proc/%d/oom_score_adj" % pid) as fh:
            return int(fh.read().strip())
    except (OSError, ValueError):
        return None


def write_adj(pid, value):
    try:
        with open("/proc/%d/oom_score_adj" % pid, "w") as fh:
            fh.write(str(value))
        return True
    except OSError:
        return False


class OomGuard:
    def __init__(self):
        self.checked = {}   # pid -> start time of processes already looked at
        self.reset = 0

    def run(self, watcher):
        """Returns the log lines of this pass."""
        lines = []
        api = watcher.np
        if watcher.dry or not api or os.path.exists(OOM_OFF):
            return lines
        if read_adj(api) != OOM_API and write_adj(api, OOM_API):
            lines.append("%s oom guard: api pid %d oom_score_adj -> %d" % (VERSION, api, OOM_API))
        procs = watcher.procs
        for pid, p in procs.items():
            if pid == api or self.checked.get(pid) == p.start:
                continue
            self.checked[pid] = p.start
            # only inside the VidForge container: host services such as dbus carry the same value on purpose
            if read_adj(pid) == OOM_API and watcher.in_container(p) and write_adj(pid, 0):
                self.reset += 1
                if self.reset <= 5 or self.reset % 1000 == 0:
                    lines.append("%s oom guard: %s pid %d inherited %d -> 0 (%d so far)" % (VERSION, p.comm, pid, OOM_API, self.reset))
        if len(self.checked) > 2 * len(procs) + 500:
            self.checked = {pid: start for pid, start in self.checked.items() if pid in procs}
        return lines


def read_stat(path):
    """(comm, fields after the name) of a stat file, or None."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    a = raw.find(b"(")
    b = raw.rfind(b")")
    if a < 0 or b < 0:
        return None
    return raw[a + 1:b].decode("utf-8", "replace"), raw[b + 2:].split()


def snapshot():
    procs = {}
    try:
        names = os.listdir("/proc")
    except OSError:
        return procs
    for name in names:
        if not name.isdigit():
            continue
        got = read_stat("/proc/" + name + "/stat")
        if not got:
            continue
        comm, f = got
        try:
            # after the name: state ppid pgrp session ... nice is field 19 of the line, start time field 22
            procs[int(name)] = Proc(int(name), int(f[1]), int(f[3]), int(f[16]), comm, int(f[19]))
        except (IndexError, ValueError):
            continue
    return procs


class Watcher:
    def __init__(self, dry=False, out=None):
        self.dry = dry
        self.out = out or (lambda text: print(text, flush=True))
        self.cmd_cache = {}       # pid -> [start, comm, cmdline, sightings]
        self.cg_cache = {}        # pid -> [start, text]
        self.np = None            # API pid
        self.cid = ""
        self.sh = None            # spawn-helper pid
        self.seen = set()         # R3
        self.seen2 = set()        # R6
        self.seen3 = set()        # R4
        self.counts = dict(boosted=0, final=0, probe=0, shuttled=0, cli=0, ffaudio=0, anims=0)
        self.last_log = time.time()
        self.pending = {}         # dry: (rule, pid, target) -> passes in a row
        self.pending_now = set()
        self.procs = {}
        self.autogroup_ok = None

    # -- reading
    def cmdline(self, p):
        c = self.cmd_cache.get(p.pid)
        if c and c[0] == p.start and c[1] == p.comm and c[3] >= 3:
            return c[2]
        try:
            with open("/proc/%d/cmdline" % p.pid, "rb") as fh:
                text = fh.read().replace(b"\0", b" ").decode("utf-8", "replace")
        except OSError:
            text = ""
        sightings = c[3] + 1 if c and c[0] == p.start and c[1] == p.comm else 1
        self.cmd_cache[p.pid] = [p.start, p.comm, text, sightings]
        return text

    def in_container(self, p):
        if not self.cid:
            return False
        c = self.cg_cache.get(p.pid)
        if not c or c[0] != p.start:
            try:
                with open("/proc/%d/cgroup" % p.pid) as fh:
                    text = fh.read()
            except OSError:
                return False
            c = self.cg_cache[p.pid] = [p.start, text]
        return self.cid in c[1]

    @staticmethod
    def tids(pid):
        try:
            return [int(t) for t in os.listdir("/proc/%d/task" % pid)]
        except OSError:
            return []

    @staticmethod
    def thread_nice(pid, tid):
        got = read_stat("/proc/%d/task/%d/stat" % (pid, tid))
        try:
            return int(got[1][16]) if got else None
        except (IndexError, ValueError):
            return None

    # -- writing
    def set_nice(self, rule, p, target, tids=None, per_thread=None):
        """Sets every thread of p (or the given ones) to target. Returns True when something was (or would be) set."""
        ids = tids if tids is not None else self.tids(p.pid)
        if not ids:
            return False
        if self.dry:
            differs = [t for t in ids if self.thread_nice(p.pid, t) not in (None, per_thread(t) if per_thread else target)]
            if differs:
                key = (rule, p.pid, target)
                self.pending_now.add(key)
                n = self.pending.get(key, 0) + 1
                self.pending[key] = n
                if n == 3:
                    self.out("%s DIFF %s pid %d (%s) %d thread(s) not at %s: nice %s | %s" % (stamp(), rule, p.pid, p.comm, len(differs), target,
                             p.nice, self.cmdline(p)[:110]))
        else:
            for t in ids:
                try:
                    os.setpriority(os.PRIO_PROCESS, t, per_thread(t) if per_thread else target)
                except OSError:
                    pass
        if tids is None:
            p.nice = target      # later rules of this pass see the new value, as a fresh "ps" did in v24
        return True

    # -- discovery
    def find_api(self):
        if self.np and self.np in self.procs:
            return
        try:
            self.cid = subprocess.run(["docker", "inspect", "-f", "{{.Id}}", CONTAINER], capture_output=True, text=True, timeout=20).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            self.cid = ""
        self.np = None
        self.sh = None
        self.cg_cache.clear()
        if not self.cid:
            return
        for p in self.procs.values():
            if RX_API.search(self.cmdline(p)) and self.in_container(p):
                self.np = p.pid

    def find_helper(self):
        if self.sh and self.sh in self.procs:
            return
        self.sh = None
        for p in self.procs.values():
            if RX_HELPER.search(self.cmdline(p)) and self.in_container(p):
                self.sh = p.pid
        if self.sh and not self.dry:
            log("v22 tracking spawn-helper pid %s (api pid %s)" % (self.sh, self.np))

    # -- one pass
    def run_pass(self):
        self.procs = procs = snapshot()
        self.pending_now = set()
        for pid in [k for k in self.cmd_cache if k not in procs]:
            del self.cmd_cache[pid]
        for pid in [k for k in self.cg_cache if k not in procs]:
            del self.cg_cache[pid]
        cmds = {p.pid: self.cmdline(p) for p in procs.values()}
        self.find_api()
        api = procs.get(self.np) if self.np else None
        if self.cid and api:
            self.find_helper()
            # R0
            try:
                with open("/proc/%d/autogroup" % api.pid) as fh:
                    current = fh.read().strip()
            except OSError:
                current = None
            if current is not None and not current.endswith("nice %d" % AG) and not self.dry:
                try:
                    with open("/proc/%d/autogroup" % api.pid, "w") as fh:
                        fh.write(str(AG))
                    with open("/proc/%d/autogroup" % api.pid) as fh:
                        log("api pid %d %s" % (api.pid, fh.read().strip()))
                except OSError:
                    pass
            # R1
            tids = self.tids(api.pid)
            want = lambda t: MAIN if t == api.pid else HELPER
            if self.dry:
                self.set_nice("R1", api, HELPER, tids=tids, per_thread=want)
            else:
                for t in tids:
                    if self.thread_nice(api.pid, t) != want(t):
                        try:
                            os.setpriority(os.PRIO_PROCESS, t, want(t))
                        except OSError:
                            pass
            sid = api.sid
            # R2
            for p in list(procs.values()):
                if p.sid != sid or p.pid == api.pid or (p.nice == CHILD and "leaderboard-offload-child" not in cmds.get(p.pid, "")):
                    continue
                cmd = cmds.get(p.pid, "")
                target = CHILD
                if any(name in cmd for name in CLI_NAMES):
                    target = CLI
                elif p.comm in ("ffmpeg", "ffprobe"):
                    target = classify_ff(p.comm, cmd)
                self.set_nice("R2", p, target)
            # R3
            # v25h (2026-12-22): bin/ffmpeg-shim.sh rule sync-final keeps its shell (comm "ffmpeg") and starts the real ffmpeg below it. Only
            # the shell was raised, the mix itself stayed at CHILD with 0.15 of a core: music 5-19 min per video instead of 1-2.
            shims = {p.pid for p in procs.values() if self.sh and p.ppid == self.sh and p.comm == "ffmpeg"}
            alive = set()
            for p in list(procs.values()):
                if not ((p.sid == sid or (self.sh and p.ppid == self.sh) or p.ppid in shims) and p.nice == CHILD and p.comm in ("ffmpeg", "ffprobe")):
                    continue
                alive.add(p.pid)
                if p.pid in self.seen:
                    continue
                cmd = cmds.get(p.pid, "")
                if not cmd:
                    continue
                target = classify_ff(p.comm, cmd)
                if target != CHILD and self.set_nice("R3", p, target):
                    self.counts["boosted"] += 1
                    if p.comm == "ffprobe":
                        self.counts["probe"] += 1
                    elif target == FINAL:
                        self.counts["final"] += 1
                        if not self.dry:
                            log("v22 final-boost %s pid %d -> nice %d" % (p.comm, p.pid, target))
            self.seen = alive
            # R4
            alive3 = set()
            for p in list(procs.values()):
                if not RX_CLI.search(cmds.get(p.pid, "")) or not self.in_container(p):
                    continue
                alive3.add(p.pid)
                if p.pid in self.seen3:
                    continue
                if p.nice != CHILD:
                    continue
                if self.set_nice("R4", p, CLI):
                    self.counts["cli"] += 1
            self.seen3 = alive3
            if alive3:
                for p in list(procs.values()):
                    if p.comm in ("ffmpeg", "ffprobe") and p.nice == CLI and p.ppid in alive3:
                        self.set_nice("R4b", p, CHILD)
        # R5
        if self.cid and api:
            for p in list(procs.values()):
                if p.nice == MAIN and p.pid != api.pid and self.in_container(p):
                    self.set_nice("R5", p, API)
        # R6
        if self.cid:
            workers = {p.pid for p in procs.values() if RX_WORKER.search(cmds.get(p.pid, ""))}
            alive2 = set()
            for p in list(procs.values()):
                if not (p.comm == "ffmpeg" and p.nice == 0 and p.ppid in workers):
                    continue
                alive2.add(p.pid)
                if p.pid in self.seen2:
                    continue
                if not self.in_container(p):
                    continue
                if fflow_audio(cmds.get(p.pid, "")) and self.set_nice("R6", p, FINAL):
                    self.counts["ffaudio"] += 1
                    if not self.dry:
                        log("v20 fflow audio ffmpeg %d -> nice %d" % (p.pid, FINAL))
            self.seen2 = alive2
        # R7
        pool = {p.pid for p in procs.values() if RX_POOL.search(cmds.get(p.pid, ""))}
        for pid in pool:
            p = procs[pid]
            if p.nice != SHUTTLE and self.set_nice("R7", p, SHUTTLE):
                self.counts["shuttled"] += 1
        if pool:
            for p in list(procs.values()):
                if p.comm == "ffmpeg" and p.nice == SHUTTLE and p.ppid in pool:
                    self.set_nice("R7b", p, 0)
        # R9 (2026-12-21) small services first; R10 the FFlow workers' own python (it feeds the encoders), never their children
        if self.cid:
            for p in list(procs.values()):
                if p.nice != SHUTTLE and RX_SERVICE.search(cmds.get(p.pid, "")) and self.in_container(p):
                    self.set_nice("R9", p, SHUTTLE)
            for pid in workers:
                p = procs[pid]
                if p.nice != WORKER and self.in_container(p):
                    self.set_nice("R10", p, WORKER)
            for p in list(procs.values()):
                if p.nice == WORKER and p.ppid in workers and p.pid not in workers:
                    self.set_nice("R10b", p, 0)
        # R11 (2026-12-22) Remotion and map renders: own sessions below the spawn helper, so R2/R3 never see their Chrome. A map has a
        # fixed limit of 300 s (normal 20-90 s, starved over 300 s = picture instead of the map), so it ranks with the animations.
        if self.cid:
            for rx, want in ((RX_REMOTION, remotion_nice()), (RX_GEOMAP, ANIM)):
                tree = {p.pid for p in procs.values() if rx.search(cmds.get(p.pid, ""))}
                grown = bool(tree)
                while grown:
                    more = {p.pid for p in procs.values() if p.ppid in tree and p.pid not in tree}
                    tree |= more
                    grown = bool(more)
                for pid in tree:
                    p = procs[pid]
                    if p.nice != want and self.in_container(p):
                        self.set_nice("R11", p, want)
        # R8
        if self.cid:
            hf = {p.pid for p in procs.values() if RX_HF.search(cmds.get(p.pid, ""))}
            if hf:
                for p in list(procs.values()):
                    # v25b: any process of a render, whatever its name; never one in the API session (R2 owns those)
                    if p.nice <= ANIM or (api is not None and p.sid == api.sid):
                        continue
                    if p.pid in hf:
                        if self.in_container(p) and self.set_nice("R8", p, ANIM):
                            self.counts["anims"] += 1
                        continue
                    q = p.ppid
                    hit = False
                    for _ in range(8):
                        if q <= 1:
                            break
                        if q in hf:
                            hit = True
                            break
                        parent = procs.get(q)
                        q = parent.ppid if parent else 0
                    if hit and self.in_container(p) and self.set_nice("R8", p, ANIM):
                        self.counts["anims"] += 1
        if self.dry:
            for key in [k for k in self.pending if k not in self.pending_now]:
                del self.pending[key]
        elif time.time() - self.last_log >= 1800:
            c = self.counts
            log("%s boosted %d ff (%d final, %d ffprobe), %d pool workers, %d home clis, %d fflow audio ffmpeg, %d anim render processes (api pid %s)" % (
                VERSION, c["boosted"], c["final"], c["probe"], c["shuttled"], c["cli"], c["ffaudio"], c["anims"], self.np))
            self.last_log = time.time()


def main(argv):
    if "--classify" in argv:
        for line in sys.stdin:
            line = line.rstrip("\n")
            if "\t" not in line:
                continue
            comm, cmd = line.split("\t", 1)
            print("%s\t%s\t%s" % (classify_ff(comm, cmd), "1" if is_final_mix(cmd) else "0", "1" if fflow_audio(cmd) else "0"))
        return 0
    dry = "--dry" in argv
    seconds = None
    if dry:
        rest = [a for a in argv[argv.index("--dry") + 1:] if not a.startswith("-")]
        seconds = float(rest[0]) if rest else 60.0
    watcher = Watcher(dry=dry)
    guard = OomGuard()
    if not dry:
        log("vf-api-priority %s started (autogroup nice %d, api main nice %d, api helper threads nice %d, session children nice %d, final nice %d, audio nice %d)" % (
            VERSION, AG, MAIN, HELPER, CHILD, FINAL, AUDIO))
    started = time.time()
    passes = 0
    spent = 0.0
    last_error = 0.0
    while True:
        t0 = time.time()
        try:
            watcher.run_pass()
            for line in guard.run(watcher):
                log(line)
        except Exception as error:      # one bad pass must not stop the service
            if time.time() - last_error > 60:
                last_error = time.time()
                log("%s pass failed: %s: %s" % (VERSION, type(error).__name__, str(error)[:200]))
        spent += time.time() - t0
        passes += 1
        if dry and time.time() - started >= seconds:
            print("%s dry run: %d passes in %.0f s, %.1f ms per pass, api pid %s, spawn-helper %s, %d processes, still differing now: %d" % (
                stamp(), passes, time.time() - started, spent / passes * 1000, watcher.np, watcher.sh, len(watcher.procs),
                len([k for k, n in watcher.pending.items() if n >= 3])), flush=True)
            return 0
        time.sleep(1)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
