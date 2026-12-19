#!/usr/bin/env python3
"""Watches the VidForge image search (search app, uvicorn :8093 in the vidforge container). HOST side, cron.

Owner 2026-11-30: "Beobachte dann das unser search wieder halbwegs funktioniert nicht das nochmal so ein
riesen ausfall ist." That morning the search delivered no image for 40 minutes before anyone noticed.

Every run measures the last 10 minutes from the search database (read-only) and the app's /health:
  images   tasks that ended with at least one image
  failed   tasks that failed
  stuck    tasks in work for over 4 minutes without an image
  queue    waiting tasks and the age of the oldest
and writes ONE status line to the log when the state is not ok or has changed (plus one line every
10 minutes). States: ok | ALERT <reasons>.

It repairs only what is known, safe and lost on every restart of the search app:
  nofile    the open-file limit falls back to 1024 -> prlimit 65536 (vf-search-engine-nofile)
  workers   the app starts with 3 workers and the API only sends its number at its own start or on a
            settings change -> the unchanged provider limits are sent once more through the app's own
            settings handler (rp/set-route-run.sh), at most every 15 minutes
  priority  the app starts at nice 0 and its single event-loop thread then waits for a CPU behind the
            renders and encodes (nice -5 to -20): on 09.12.2026 it ran 1.1 s and waited 5.6 s of every
            10 s, its database writes fell 18 minutes behind and every image search timed out
            (18:42-19:10Z) -> every thread of the app is set to nice -10
  realtime  nice alone was not enough: on 19.12.2026 the event-loop thread still waited 3.4 s of every 12 s at
            nice -10 and at -20 (three backlogs that night, 250 segments without a web image). As round-robin
            real-time thread (priority 1) it waited 0.02 s and did 35 % more work (A/B, two rounds each). Only
            the main thread gets it, with reset-on-fork: threads it starts must stay normal (without the flag
            37 worker threads inherited it within minutes). Any other real-time thread of the app is put back.
            Off: touch vf-search-guard-rt.off (the guard then puts the main thread back as well)
  hung      /health unanswered in 4 runs in a row -> TERM (the supervisor starts it again), at most once
            per 30 minutes. When the same process is still there at the next run it is KILLed: on
            09.12.2026 the app closed its port after the TERM and then stayed alive without one
  spiral    a long, old queue and next to nothing delivered in two runs in a row (see spiral()) ->
            search-flush-restart.sh: the waiting tasks are set to expired (their clients are gone), the
            app is restarted, limits and worker count are put back; at most every 30 minutes
  damaged   the database file starts with an HTTP response (the search app wrote one of its own answers
            into it: 21.11., 23.11. and 01.12.2026, when every image search failed for 91 minutes) in two
            runs in a row -> search-db-fresh.sh: the file is moved aside and kept, the app starts with a
            new database, proxies and worker count are put back; at most every 30 minutes, 3 per day
            Since 01.12. 06:15Z the guard does not wait for its next run for this: after the normal run it
            stays for 100 s and reads the first bytes of the file every 5 s (watch phase). The damage is
            repaired about 10 s after it happens instead of after 2-4 minutes. Same limits.
Everything else (no images, low success, backlog, dead proxies) only raises ALERT: the cause has to be
looked at, a blind restart did not help on 2026-11-30.

Usage: vf-search-guard.py            one run plus the watch phase (cron; takes about 100 s)
       vf-search-guard.py --once     one run without the watch phase
       vf-search-guard.py --report   last state, the ALERT lines and actions of the last 40 minutes
       vf-search-guard.py --dry      one run without repairs and without writing state
Off:   touch /opt/aufsetzen/claude-watch/vf-search-guard.off
"""
import datetime
import json
import os
import sqlite3
import subprocess
import sys
import time

BASE = "/opt/aufsetzen/claude-watch"
VOLUME = os.environ.get("VF_DATA_DIR", "/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data")
SEARCH_DB = VOLUME + "/engines/search/db.sqlite"
APP_DB = VOLUME + "/vidforge.db"
CONTAINER = os.environ.get("VF_CONTAINER", "aufsetzen-vidforge")
STATE = os.environ.get("VF_SEARCH_GUARD_STATE", BASE + "/vf-search-guard.state.json")
LOG = os.environ.get("VF_SEARCH_GUARD_LOG", "/var/log/vf-search-guard.log")
OFF = BASE + "/vf-search-guard.off"
PATTERN = "[u]vicorn app.main:app --host 127.0.0.1 --port 8093"
WINDOW_MIN = 10
NOFILE = 65536
APP_DEFAULT_WORKERS = 3
NICE = -10            # every thread of the search app (see "priority" above)
RT_PRIO = 1           # round-robin real-time priority of the event-loop thread only (see "realtime" above)
RT_OFF = BASE + "/vf-search-guard-rt.off"
RT_POLICIES = (1, 2)  # SCHED_FIFO, SCHED_RR as /proc/<pid>/task/<tid>/stat shows them
KILL_AFTER_S = 60     # a process that is still there this long after the guard's TERM is KILLed
FLUSH_SCRIPT = BASE + "/search-flush-restart.sh"
FLUSH_GAP_S = 1800


def utc():
    return datetime.datetime.now(datetime.timezone.utc)


def stamp(moment=None):
    return (moment or utc()).strftime("%Y-%m-%dT%H:%M:%SZ")


def run(cmd, timeout=20):
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
        return done.returncode, done.stdout.strip(), done.stderr.strip()
    except (OSError, subprocess.SubprocessError) as error:
        return 1, "", str(error)


def search_pid():
    code, out, _ = run(["pgrep", "-f", PATTERN])
    return int(out.split()[0]) if code == 0 and out.split() else None


def nofile_soft(pid):
    try:
        with open(f"/proc/{pid}/limits", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("Max open files"):
                    return int(line.split()[3])
    except (OSError, ValueError, IndexError):
        pass
    return None


def worst_nice(pid, root="/proc"):
    """The highest nice value among the threads of the process (0 = default, lower = more CPU), or None."""
    worst = None
    try:
        threads = os.listdir(f"{root}/{pid}/task")
    except OSError:
        return None
    for tid in threads:
        try:
            with open(f"{root}/{pid}/task/{tid}/stat", encoding="utf-8") as handle:
                value = int(handle.read().rsplit(")", 1)[1].split()[16])
        except (OSError, ValueError, IndexError):
            continue
        worst = value if worst is None else max(worst, value)
    return worst


def thread_policies(pid, root="/proc"):
    """{tid: scheduling policy number} of every thread of the process (0 = normal, 1 = FIFO, 2 = round robin)."""
    found = {}
    try:
        threads = os.listdir(f"{root}/{pid}/task")
    except OSError:
        return found
    for tid in threads:
        try:
            with open(f"{root}/{pid}/task/{tid}/stat", encoding="utf-8") as handle:
                found[int(tid)] = int(handle.read().rsplit(")", 1)[1].split()[38])
        except (OSError, ValueError, IndexError):
            continue
    return found


def realtime_plan(pid, policies, off):
    """What to change: (main thread to real-time?, main thread back to normal?, other threads to put back). Pure."""
    if pid not in policies:
        return False, False, []
    main_rt = policies[pid] in RT_POLICIES
    strays = sorted(tid for tid, policy in policies.items() if tid != pid and policy in RT_POLICIES)
    return (not main_rt and not off), (main_rt and off), strays


def apply_realtime(pid, plan):
    """Carries out realtime_plan(). Returns the action texts."""
    to_rt, to_normal, strays = plan
    done = []
    back = 0
    for tid in strays:
        try:
            os.sched_setscheduler(tid, os.SCHED_OTHER, os.sched_param(0))
            os.setpriority(os.PRIO_PROCESS, tid, NICE)
            back += 1
        except OSError:
            pass
    if strays:
        done.append(f"{back} of {len(strays)} stray real-time threads back to normal")
    try:
        if to_rt:
            os.sched_setscheduler(pid, os.SCHED_RR | os.SCHED_RESET_ON_FORK, os.sched_param(RT_PRIO))
            done.append(f"event loop -> real-time rr {RT_PRIO}")
        elif to_normal:
            os.sched_setscheduler(pid, os.SCHED_OTHER, os.sched_param(0))
            os.setpriority(os.PRIO_PROCESS, pid, NICE)
            done.append("event loop back to normal (rt off file)")
    except OSError as error:
        done.append(f"real-time change failed: {str(error)[:60]}")
    return done


def set_nice(pid, value=NICE):
    """Sets every thread of the process to `value` (threads started later inherit it). Returns how many were set."""
    done = 0
    try:
        threads = os.listdir(f"/proc/{pid}/task")
    except OSError:
        return 0
    for tid in threads:
        try:
            os.setpriority(os.PRIO_PROCESS, int(tid), value)
            done += 1
        except (OSError, ValueError):
            pass
    return done


def spiral(counts):
    """True when the app only works for clients that are gone. The API gives a search request 30 s; an app that
    has fallen behind answers later, so the API never learns the task id and cannot cancel. The task is still
    created and worked through, oldest first, while every new request waits behind it and times out as well.
    Seen 09.12.2026: 664 waiting (oldest 1423 s) with 33 delivered in 10 minutes, then 0 for 20 minutes.
    A queue that is only long (the app still delivers a tenth of it in 10 minutes) is not a spiral."""
    return bool(counts) and counts["queued"] >= 50 and counts["oldest_s"] > 600 and counts["images"] * 10 < counts["queued"]


def flush_due(state, runs, now):
    """The flush + restart is due after two spiral runs in a row, at most every FLUSH_GAP_S. Pure."""
    return runs >= 2 and now - float(state.get("flush_at") or 0) > FLUSH_GAP_S


def kill_due(state, pid, now):
    """True when the guard sent TERM to this very process over KILL_AFTER_S ago and it is still there. Pure."""
    return bool(pid) and state.get("term_pid") == pid and now - float(state.get("term_at") or 0) > KILL_AFTER_S


def do_flush(state, now_s):
    """Runs the flush + restart and returns the text for the log. The time is stored BEFORE, like do_fresh()."""
    state["flush_at"] = now_s
    state["spiral_runs"] = 0
    state["term_pid"] = None
    save_state(state)
    code, out, err = run([FLUSH_SCRIPT], timeout=420)
    lines = [text for text in (out or err).splitlines() if text.strip()]
    first = lines[0][:110] if lines else ""
    last = lines[-1][:140] if lines else ""
    return f"backlog flushed + app restarted: {first} ... {last}" if code == 0 else f"flush + restart FAILED ({code}): {last}"


def health():
    code, out, _ = run(["docker", "exec", CONTAINER, "curl", "-s", "-m", "5", "http://127.0.0.1:8093/health"], timeout=15)
    if code != 0 or not out:
        return None
    try:
        data = json.loads(out)
    except ValueError:
        return None
    return data if isinstance(data, dict) and "workers" in data else None


FRESH_SCRIPT = BASE + "/search-db-fresh.sh"
FRESH_GAP_S = 1800
FRESH_PER_DAY = 3


def db_head(path=SEARCH_DB):
    """What the search database file starts with: 'sqlite', 'http' (an HTTP response was written into the
    file; nothing in it can be read any more) or 'other' (missing, empty, anything else)."""
    try:
        with open(path, "rb") as handle:
            head = handle.read(16)
    except OSError:
        return "other"
    if head.startswith(b"SQLite format 3" + bytes(1)):
        return "sqlite"
    return "http" if head.startswith(b"HTTP/1.") else "other"


def fresh_due(head, runs, earlier, now):
    """A fresh database is due when the file showed the HTTP damage in two runs in a row, the last fresh one
    is over 30 minutes ago and fewer than three were made in the last 24 hours. Pure, so it can be tested."""
    recent = [t for t in earlier if now - t < 86400]
    return head == "http" and runs >= 2 and len(recent) < FRESH_PER_DAY and (not recent or now - max(recent) > FRESH_GAP_S)


WATCH_S = 100        # cron starts a run every 120 s (flock: a run that is still going is not started twice)
WATCH_STEP_S = 5
CONFIRM_S = 3


def do_fresh(state, limit, earlier, now_s):
    """Runs the fresh-database repair and returns the text for the log. The time is stored BEFORE the repair, so a
    run that starts meanwhile cannot repair a second time."""
    state["db_fresh_at"] = [t for t in earlier if now_s - t < 86400] + [now_s]
    state["db_damaged_runs"] = 0
    save_state(state)
    code, out, err = run([FRESH_SCRIPT] + ([str(limit)] if limit else []), timeout=420)
    lines = [text for text in (out or err).splitlines() if text.strip()]
    last = lines[-1][:160] if lines else ""
    return f"search db fresh: {last}" if code == 0 else f"search db fresh FAILED ({code}): {last}"


def watch(state, limit, seconds=WATCH_S, step=WATCH_STEP_S, head=db_head, sleep=time.sleep, clock=time.time, repair=do_fresh):
    """The watch phase: until `seconds` are over, reads the start of the database file every `step` seconds. When
    it is an HTTP response twice, CONFIRM_S apart, and a fresh database is due (fresh_due: gap and daily limit),
    the repair runs at once. Returns the repair's log text, or None when nothing was done."""
    end = clock() + seconds
    while clock() < end:
        sleep(step)
        if head() != "http":
            continue
        sleep(CONFIRM_S)
        if head() != "http":
            continue
        earlier = [float(t) for t in state.get("db_fresh_at") or []]
        if not fresh_due("http", 2, earlier, clock()):
            return None  # over the limits: the normal runs keep reporting the ALERT
        return repair(state, limit, earlier, clock())
    return None


def search_limit_setting():
    """The search limit the owner set in the app (general.providerLimitOverrides.search), or None."""
    try:
        db = sqlite3.connect("file:" + APP_DB + "?mode=ro", uri=True, timeout=3)
        row = db.execute("select value_json from app_settings where key = 'general'").fetchone()
        db.close()
        limits = (json.loads(row[0]) if row else {}).get("providerLimitOverrides")
        value = limits.get("search") if isinstance(limits, dict) else None
        return (int(value), limits) if isinstance(value, (int, float)) and value > 0 else (None, None)
    except (sqlite3.Error, ValueError, TypeError):
        return None, None


def measure(now=None, path=SEARCH_DB, window_min=WINDOW_MIN):
    """Counts of the last `window_min` minutes from the search database; None when it cannot be read."""
    now = now or utc()
    since = (now - datetime.timedelta(minutes=window_min)).strftime("%Y-%m-%dT%H:%M:%S")
    stuck_before = (now - datetime.timedelta(seconds=240)).strftime("%Y-%m-%dT%H:%M:%S")
    try:
        db = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=3)
        images = db.execute("select count(*) from tasks where task_type = 'image_search' and completed_at >= ? and successful_count > 0", (since,)).fetchone()[0]
        failed = db.execute("select count(*) from tasks where task_type = 'image_search' and status = 'failed' and completed_at >= ?", (since,)).fetchone()[0]
        stuck = db.execute("select count(*) from tasks where task_type = 'image_search' and status = 'processing' and started_at < ? and successful_count = 0", (stuck_before,)).fetchone()[0]
        queued, oldest = db.execute("select count(*), min(created_at) from tasks where status = 'queued'").fetchone()
        dead = db.execute("select count(*) from proxies where is_active = 1 and consecutive_failures >= 3").fetchone()[0]
        active = db.execute("select count(*) from proxies where is_active = 1").fetchone()[0]
        db.close()
    except sqlite3.Error:
        return None
    age = 0
    if oldest:
        try:
            age = int((now - datetime.datetime.fromisoformat(oldest.replace("Z", "+00:00"))).total_seconds())
        except ValueError:
            age = 0
    return {"images": images, "failed": failed, "stuck": stuck, "queued": queued, "oldest_s": max(age, 0), "dead_proxies": dead, "proxies": active}


def judge(counts, app, limit, soft, pid):
    """The list of reasons for an ALERT; empty = ok. Pure, so it can be tested."""
    reasons = []
    if pid is None:
        reasons.append("process missing")
    if app is None:
        reasons.append("health unanswered")
    else:
        if not app.get("searxng_reachable", True):
            reasons.append("searxng unreachable")
        configured = int(app.get("configured_concurrency") or 0)
        if limit and configured <= APP_DEFAULT_WORKERS < limit:
            reasons.append(f"workers {configured} of {limit}")
    if soft is not None and soft < NOFILE:
        reasons.append(f"nofile {soft}")
    if counts is None:
        reasons.append("search db unreadable")
        return reasons
    trouble = counts["failed"] + counts["stuck"]
    if counts["images"] == 0 and trouble >= 15:
        reasons.append(f"no images ({counts['failed']} failed, {counts['stuck']} stuck)")
    elif counts["failed"] >= 30 and counts["images"] * 3 < counts["failed"]:
        reasons.append(f"low success ({counts['images']} with images, {counts['failed']} failed)")
    if counts["stuck"] >= 5:
        reasons.append(f"{counts['stuck']} tasks stuck")
    if counts["queued"] >= 50 and counts["oldest_s"] > 600:
        reasons.append(f"backlog ({counts['queued']} waiting, oldest {counts['oldest_s']} s)")
    if counts["proxies"] and counts["dead_proxies"] * 2 > counts["proxies"]:
        reasons.append(f"{counts['dead_proxies']} of {counts['proxies']} proxies dead")
    return reasons


def load_state():
    try:
        with open(STATE, encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state):
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(tmp, STATE)


def log(line):
    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def report():
    state = load_state()
    print("guard:", "OFF (switch file present)" if os.path.exists(OFF) else "on", "| last run:", state.get("last_run"), "| state:", state.get("last_summary"))
    cutoff = stamp(utc() - datetime.timedelta(minutes=40))
    try:
        with open(LOG, encoding="utf-8") as handle:
            lines = [line.rstrip("\n") for line in handle if line[:20] >= cutoff]
    except OSError:
        lines = []
    notable = [line for line in lines if " ALERT " in line or " action " in line]
    print(f"last 40 min: {len(lines)} lines, {len(notable)} with ALERT or action")
    for line in notable[-12:]:
        print("  " + line[:260])
    if lines and not notable:
        print("  " + lines[-1][:260])


def main():
    if "--report" in sys.argv:
        report()
        return
    dry = "--dry" in sys.argv
    if os.path.exists(OFF) and not dry:
        return
    now = utc()
    state = load_state()
    pid = search_pid()
    soft = nofile_soft(pid) if pid else None
    nice = worst_nice(pid) if pid else None
    app = health()
    limit, limits = search_limit_setting()
    counts = measure(now)
    reasons = judge(counts, app, limit, soft, pid)
    head = db_head() if counts is None else "sqlite"
    if head == "http":
        reasons.append("db file starts with an HTTP response")
    actions = []

    if not dry:
        # nofile: lost on every start of the search app.
        if pid and soft is not None and soft < NOFILE:
            code, _, err = run(["prlimit", f"--nofile={NOFILE}:524288", "--pid", str(pid)])
            actions.append(f"nofile {soft} -> {NOFILE}" if code == 0 else f"nofile fix failed: {err[:80]}")
        # priority: lost on every start of the search app as well.
        if pid and nice is not None and nice > NICE:
            done = set_nice(pid)
            actions.append(f"nice {nice} -> {NICE} ({done} threads)" if done else f"nice fix failed (still {nice})")
        # realtime: the event-loop thread only; lost on every start of the search app as well.
        if pid:
            actions.extend(apply_realtime(pid, realtime_plan(pid, thread_policies(pid), os.path.exists(RT_OFF))))
        # workers: the app default after a start that the API did not see.
        configured = int((app or {}).get("configured_concurrency") or 0)
        if app and limit and configured <= APP_DEFAULT_WORKERS < limit:
            seen = int(state.get("workers_low_runs") or 0) + 1
            state["workers_low_runs"] = seen
            if seen >= 2 and time.time() - float(state.get("workers_push_at") or 0) > 900:
                state["workers_push_at"] = time.time()
                code, out, err = run([BASE + "/rp/set-route-run.sh", "general", json.dumps({"providerLimitOverrides": limits})], timeout=90)
                ok = code == 0 and '"ok":true' in out
                actions.append(f"provider limits resent (search {limit})" if ok else f"resend failed: {(err or out)[-120:]}")
        else:
            state["workers_low_runs"] = 0
        # hung: no answer from /health although the process is there.
        if kill_due(state, pid, time.time()):
            # The TERM of an earlier run did not end it (09.12.2026: port closed, process alive).
            waited = int(time.time() - float(state.get("term_at") or 0))
            state["term_pid"] = None
            state["health_misses"] = 0
            code, _, err = run(["kill", "-KILL", str(pid)])
            actions.append(f"KILL pid {pid}: still there {waited} s after TERM" if code == 0 else f"KILL failed: {err[:80]}")
        elif pid and app is None:
            misses = int(state.get("health_misses") or 0) + 1
            state["health_misses"] = misses
            if misses >= 4 and time.time() - float(state.get("term_at") or 0) > 1800:
                state["term_at"] = time.time()
                state["term_pid"] = pid
                state["health_misses"] = 0
                code, _, err = run(["kill", "-TERM", str(pid)])
                actions.append(f"TERM pid {pid} after {misses} unanswered health checks" if code == 0 else f"TERM failed: {err[:80]}")
        else:
            state["health_misses"] = 0
        if state.get("term_pid") and state.get("term_pid") != pid:
            state["term_pid"] = None    # that process is gone
        # spiral: the app works for clients that are gone (see spiral()).
        spiral_runs = int(state.get("spiral_runs") or 0) + 1 if spiral(counts) else 0
        state["spiral_runs"] = spiral_runs
        if flush_due(state, spiral_runs, time.time()):
            actions.append(do_flush(state, time.time()))
        # damaged: the file starts with an HTTP response. Every search fails until the app has a new database.
        runs = int(state.get("db_damaged_runs") or 0) + 1 if head == "http" else 0
        state["db_damaged_runs"] = runs
        earlier = [float(t) for t in state.get("db_fresh_at") or []]
        if fresh_due(head, runs, earlier, time.time()):
            actions.append(do_fresh(state, limit, earlier, time.time()))

    summary = "ok" if not reasons else "ALERT " + "; ".join(reasons)
    numbers = "db unreadable" if counts is None else (
        f"10 min: {counts['images']} with images, {counts['failed']} failed, {counts['stuck']} stuck | waiting {counts['queued']}"
        f" (oldest {counts['oldest_s']} s) | proxies dead {counts['dead_proxies']}/{counts['proxies']}")
    workers = "health -" if app is None else f"workers {app.get('workers')}/{app.get('configured_concurrency')} (setting {limit})"
    rt = "-" if not pid else ("rr" if thread_policies(pid).get(pid) in RT_POLICIES else "off")
    line = f"{stamp(now)} {summary} | {numbers} | {workers} | nofile {soft} | nice {nice} | rt {rt}"
    for action in actions:
        line += f" | action {action}"
    changed = summary != state.get("last_summary")
    due = time.time() - float(state.get("last_logged_at") or 0) >= 600
    if dry:
        print(line)
        return
    if reasons or actions or changed or due:
        log(line)
        state["last_logged_at"] = time.time()
    state["last_summary"] = summary
    state["last_run"] = stamp(now)
    save_state(state)
    if "--once" not in sys.argv:
        action = watch(state, limit)
        if action:
            log(f"{stamp()} ALERT db file starts with an HTTP response (seen in the watch phase) | action {action}")


if __name__ == "__main__":
    main()
