# Tests for vf-search-guard.py: the judgement rules and the measuring query, no network, no docker.
#   python3 -m unittest test_vf_search_guard.py     (next to vf-search-guard.py)
import datetime
import importlib.util
import os
import sqlite3
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("vf_search_guard", os.path.join(HERE, "vf-search-guard.py"))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

OK_APP = {"workers": 10, "configured_concurrency": 10, "searxng_reachable": True}


def counts(**changes):
    base = {"images": 40, "failed": 5, "stuck": 0, "queued": 3, "oldest_s": 20, "dead_proxies": 271, "proxies": 1499}
    base.update(changes)
    return base


class Judge(unittest.TestCase):
    def test_a_working_search_is_ok(self):
        self.assertEqual(guard.judge(counts(), OK_APP, 10, 65536, 123), [])

    def test_a_quiet_search_is_ok(self):
        self.assertEqual(guard.judge(counts(images=0, failed=0), OK_APP, 10, 65536, 123), [])
        self.assertEqual(guard.judge(counts(images=0, failed=14), OK_APP, 10, 65536, 123), [])

    def test_the_outage_of_30_november(self):
        # 06:17Z that day: nothing delivered, 29 tasks hanging on dead proxies, 464 waiting.
        reasons = guard.judge(counts(images=0, failed=4, stuck=29, queued=464, oldest_s=1100), {"workers": 32, "configured_concurrency": 10, "searxng_reachable": True}, 10, 65536, 123)
        self.assertEqual(reasons, ["no images (4 failed, 29 stuck)", "29 tasks stuck", "backlog (464 waiting, oldest 1100 s)"])

    def test_japanese_searches_failing_at_bing(self):
        # 06:41-07:05Z: 104 with images against 194 failed is NOT below a third ...
        self.assertEqual(guard.judge(counts(images=104, failed=194), OK_APP, 10, 65536, 123), [])
        # ... but 20 against 153 is.
        self.assertEqual(guard.judge(counts(images=20, failed=153), OK_APP, 10, 65536, 123), ["low success (20 with images, 153 failed)"])

    def test_a_few_failures_never_alert(self):
        self.assertEqual(guard.judge(counts(images=2, failed=29), OK_APP, 10, 65536, 123), [])

    def test_workers_at_the_app_default_after_a_restart(self):
        app = {"workers": 3, "configured_concurrency": 3, "searxng_reachable": True}
        self.assertEqual(guard.judge(counts(), app, 10, 65536, 123), ["workers 3 of 10"])
        # A setting of 3 or less, or no setting: nothing to say.
        self.assertEqual(guard.judge(counts(), app, 3, 65536, 123), [])
        self.assertEqual(guard.judge(counts(), app, None, 65536, 123), [])
        # A derived number that is not the app default is left alone.
        self.assertEqual(guard.judge(counts(), {"workers": 8, "configured_concurrency": 8, "searxng_reachable": True}, 10, 65536, 123), [])

    def test_nofile_health_process_and_db(self):
        self.assertEqual(guard.judge(counts(), OK_APP, 10, 1024, 123), ["nofile 1024"])
        self.assertEqual(guard.judge(counts(), None, 10, 65536, 123), ["health unanswered"])
        self.assertEqual(guard.judge(counts(), None, 10, None, None), ["process missing", "health unanswered"])
        self.assertEqual(guard.judge(None, OK_APP, 10, 65536, 123), ["search db unreadable"])
        self.assertEqual(guard.judge(counts(), {**OK_APP, "searxng_reachable": False}, 10, 65536, 123), ["searxng unreachable"])

    def test_backlog_needs_both_many_and_old(self):
        self.assertEqual(guard.judge(counts(queued=300, oldest_s=90), OK_APP, 10, 65536, 123), [])
        self.assertEqual(guard.judge(counts(queued=10, oldest_s=900), OK_APP, 10, 65536, 123), [])
        self.assertEqual(guard.judge(counts(queued=60, oldest_s=700), OK_APP, 10, 65536, 123), ["backlog (60 waiting, oldest 700 s)"])

    def test_more_than_half_the_proxies_dead(self):
        self.assertEqual(guard.judge(counts(dead_proxies=800), OK_APP, 10, 65536, 123), ["800 of 1499 proxies dead"])
        self.assertEqual(guard.judge(counts(dead_proxies=0, proxies=0), OK_APP, 10, 65536, 123), [])


class Measure(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "db.sqlite")
        db = sqlite3.connect(self.path)
        db.execute("create table tasks (id text, task_type text, status text, created_at text, started_at text, completed_at text, successful_count integer)")
        db.execute("create table proxies (url text, is_active integer, consecutive_failures integer)")
        self.now = datetime.datetime(2026, 11, 30, 7, 30, 0, tzinfo=datetime.timezone.utc)

        def at(seconds_ago):
            return (self.now - datetime.timedelta(seconds=seconds_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")

        rows = [
            ("a", "image_search", "completed", at(100), at(90), at(80), 7),      # with images
            ("b", "image_search", "expired", at(300), at(290), at(280), 7),      # fetched and deleted by the client: still a success
            ("c", "image_search", "failed", at(200), at(190), at(180), 0),       # failed
            ("d", "image_search", "failed", at(2000), at(1990), at(1980), 0),    # failed, but before the window
            ("e", "image_search", "completed", at(900), at(890), at(880), 7),    # with images, before the window
            ("f", "image_search", "processing", at(400), at(300), None, 0),      # stuck: in work for 5 minutes, no image
            ("g", "image_search", "processing", at(100), at(60), None, 0),       # in work for a minute: not stuck
            ("h", "image_search", "processing", at(400), at(300), None, 3),      # slow but delivering: not stuck
            ("i", "image_search", "queued", at(700), None, None, 0),
            ("j", "image_search", "queued", at(30), None, None, 0),
            ("k", "web_search", "failed", at(100), at(90), at(80), 0),           # another task type
        ]
        db.executemany("insert into tasks values (?, ?, ?, ?, ?, ?, ?)", rows)
        db.executemany("insert into proxies values (?, ?, ?)", [("p1", 1, 0), ("p2", 1, 5), ("p3", 1, 2), ("p4", 0, 9)])
        db.commit()
        db.close()

    def tearDown(self):
        self.dir.cleanup()

    def test_counts_of_the_window(self):
        self.assertEqual(guard.measure(self.now, self.path),
                         {"images": 2, "failed": 1, "stuck": 1, "queued": 2, "oldest_s": 700, "dead_proxies": 1, "proxies": 3})

    def test_a_missing_database_gives_none(self):
        self.assertIsNone(guard.measure(self.now, os.path.join(self.dir.name, "nope.sqlite")))



class DamagedDatabase(unittest.TestCase):
    def head_of(self, data):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "db.sqlite")
            if data is not None:
                with open(path, "wb") as handle:
                    handle.write(data)
            return guard.db_head(path)

    def test_the_start_of_the_file_is_recognised(self):
        self.assertEqual(self.head_of(b"SQLite format 3" + bytes(1) + bytes([16, 0, 2, 2, 0, 64, 32, 32]) + bytes(80)), "sqlite")
        self.assertEqual(self.head_of(b"HTTP/1.1 200 OK" + bytes([13, 10]) + b"date: Tue, 01 Dec 2026 03:53:02 GMT" + bytes([13, 10]) + b"server: uvicorn"), "http")
        self.assertEqual(self.head_of(b"HTTP/1.1 500 Internal Server Error"), "http")
        self.assertEqual(self.head_of(b"SQLite format 3 without the zero byte"), "other")
        self.assertEqual(self.head_of(b"something else"), "other")
        self.assertEqual(self.head_of(b""), "other")
        self.assertEqual(self.head_of(None), "other")

    def test_a_real_database_is_never_replaced(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "db.sqlite")
            db = sqlite3.connect(path)
            db.execute("create table tasks (id integer)")
            db.commit()
            db.close()
            self.assertEqual(guard.db_head(path), "sqlite")
        for runs in (0, 2, 50):
            self.assertFalse(guard.fresh_due("sqlite", runs, [], 1000000.0))
            self.assertFalse(guard.fresh_due("other", runs, [], 1000000.0))

    def test_the_damage_must_show_in_two_runs_in_a_row(self):
        now = 1000000.0
        self.assertFalse(guard.fresh_due("http", 1, [], now))
        self.assertTrue(guard.fresh_due("http", 2, [], now))
        self.assertTrue(guard.fresh_due("http", 3, [], now))

    def test_at_most_every_30_minutes_and_three_a_day(self):
        now = 1000000.0
        self.assertFalse(guard.fresh_due("http", 2, [now - 600], now))
        self.assertFalse(guard.fresh_due("http", 2, [now - 1800], now))
        self.assertTrue(guard.fresh_due("http", 2, [now - 1801], now))
        self.assertFalse(guard.fresh_due("http", 2, [now - 80000, now - 40000, now - 4000], now))
        self.assertTrue(guard.fresh_due("http", 2, [now - 90000, now - 40000, now - 4000], now))



class WatchPhase(unittest.TestCase):
    """The loop between two cron runs. Time is a counter that the injected sleep advances."""

    def run_watch(self, heads, state=None, seconds=100):
        clock = {"t": 1000000.0}
        calls = {"heads": 0, "repairs": []}

        def head():
            index = min(calls["heads"], len(heads) - 1)
            calls["heads"] += 1
            return heads[index]

        def sleep(seconds_):
            clock["t"] += seconds_

        def repair(state_, limit, earlier, now_s):
            calls["repairs"].append((limit, list(earlier), now_s))
            return "search db fresh: done"

        result = guard.watch(state if state is not None else {}, 20, seconds=seconds, step=5, head=head, sleep=sleep,
                             clock=lambda: clock["t"], repair=repair)
        return result, calls, clock["t"] - 1000000.0

    def test_a_healthy_file_is_only_looked_at(self):
        result, calls, elapsed = self.run_watch(["sqlite"])
        self.assertIsNone(result)
        self.assertEqual(calls["repairs"], [])
        self.assertEqual(calls["heads"], 20)
        self.assertEqual(elapsed, 100)

    def test_the_damage_is_repaired_seconds_after_it_shows(self):
        result, calls, elapsed = self.run_watch(["sqlite", "sqlite", "http", "http"])
        self.assertEqual(result, "search db fresh: done")
        self.assertEqual(len(calls["repairs"]), 1)
        self.assertEqual(calls["repairs"][0][0], 20)
        self.assertEqual(elapsed, 18)  # third look at 15 s, confirmed 3 s later

    def test_one_odd_reading_is_not_enough(self):
        result, calls, _ = self.run_watch(["http", "sqlite"])
        self.assertIsNone(result)
        self.assertEqual(calls["repairs"], [])

    def test_the_limits_also_hold_in_the_watch_phase(self):
        state = {"db_fresh_at": [1000000.0 - 600]}
        result, calls, _ = self.run_watch(["http"], state=state)
        self.assertIsNone(result)
        self.assertEqual(calls["repairs"], [])
        state = {"db_fresh_at": [1000000.0 - 4000]}
        result, calls, _ = self.run_watch(["http"], state=state)
        self.assertEqual(result, "search db fresh: done")
        self.assertEqual(calls["repairs"][0][1], [1000000.0 - 4000])


class Spiral(unittest.TestCase):
    """09.12.2026 18:42-19:10Z: the app worked through tasks whose clients had left; every live search timed out."""

    def test_the_readings_of_9_december(self):
        self.assertFalse(guard.spiral(counts(images=482, queued=600, oldest_s=945)))    # 18:40Z still delivering
        self.assertFalse(guard.spiral(counts(images=471, queued=625, oldest_s=1183)))   # 18:44Z
        self.assertTrue(guard.spiral(counts(images=33, queued=664, oldest_s=1423)))     # 18:48Z
        self.assertTrue(guard.spiral(counts(images=0, queued=721, oldest_s=1663)))      # 18:52Z

    def test_a_long_queue_that_is_served_is_not_a_spiral(self):
        self.assertFalse(guard.spiral(counts(images=60, queued=500, oldest_s=900)))
        self.assertFalse(guard.spiral(counts(images=0, queued=500, oldest_s=90)))       # long but young
        self.assertFalse(guard.spiral(counts(images=0, queued=10, oldest_s=900)))       # old but short
        self.assertFalse(guard.spiral(counts(images=0, failed=0)))                      # quiet
        self.assertFalse(guard.spiral(None))                                            # database unreadable

    def test_flush_after_two_runs_and_at_most_every_30_minutes(self):
        now = 1000000.0
        self.assertFalse(guard.flush_due({}, 1, now))
        self.assertTrue(guard.flush_due({}, 2, now))
        self.assertFalse(guard.flush_due({"flush_at": now - 1700}, 2, now))
        self.assertTrue(guard.flush_due({"flush_at": now - 1801}, 5, now))


class HungFollowUp(unittest.TestCase):
    """09.12.2026 19:04Z: the TERM closed the port, the process stayed. A second TERM is only due after 30 minutes."""

    def test_the_same_process_is_killed_after_a_minute(self):
        now = 1000000.0
        state = {"term_at": now - 120, "term_pid": 4711}
        self.assertTrue(guard.kill_due(state, 4711, now))
        self.assertFalse(guard.kill_due({"term_at": now - 30, "term_pid": 4711}, 4711, now))

    def test_another_process_or_no_term_is_left_alone(self):
        now = 1000000.0
        self.assertFalse(guard.kill_due({"term_at": now - 120, "term_pid": 4711}, 4712, now))   # restarted meanwhile
        self.assertFalse(guard.kill_due({"term_at": now - 120}, 4711, now))                      # TERM of an older guard version
        self.assertFalse(guard.kill_due({"term_at": now - 120, "term_pid": 4711}, None, now))
        self.assertFalse(guard.kill_due({}, 4711, now))


class Priority(unittest.TestCase):
    def make(self, folder, pid, nices):
        for index, value in enumerate(nices):
            path = os.path.join(folder, str(pid), "task", str(pid + index))
            os.makedirs(path)
            with open(os.path.join(path, "stat"), "w", encoding="utf-8") as handle:
                # comm may hold spaces and brackets; nice is the 19th field.
                handle.write(f"{pid + index} (uvicorn (x) y) S 1 1 1 0 -1 4194560 10 0 0 0 5 3 0 0 20 {value} 39 0 100 0 0\n")

    def test_the_worst_thread_counts(self):
        with tempfile.TemporaryDirectory() as folder:
            self.make(folder, 100, [-10, -10, 0, -10])
            self.assertEqual(guard.worst_nice(100, root=folder), 0)
            self.make(folder, 200, [-10, -10])
            self.assertEqual(guard.worst_nice(200, root=folder), -10)
            self.assertIsNone(guard.worst_nice(300, root=folder))


class Realtime(unittest.TestCase):
    """19.12.2026: only the event-loop thread is real-time; worker threads that inherited it are put back."""

    def stat(self, folder, pid, tid, policy):
        os.makedirs(os.path.join(folder, str(pid), "task", str(tid)))
        fields = ["S"] + ["0"] * 15 + ["-10"] + ["0"] * 21 + [str(policy)] + ["0"] * 10
        with open(os.path.join(folder, str(pid), "task", str(tid), "stat"), "w", encoding="utf-8") as handle:
            handle.write(f"{tid} (uvicorn app) " + " ".join(fields))

    def test_policies_are_read_per_thread(self):
        with tempfile.TemporaryDirectory() as folder:
            self.stat(folder, 100, 100, 2)
            self.stat(folder, 100, 101, 0)
            self.assertEqual(guard.thread_policies(100, root=folder), {100: 2, 101: 0})
            self.assertEqual(guard.thread_policies(300, root=folder), {})

    def test_a_fresh_app_gets_its_main_thread_set(self):
        self.assertEqual(guard.realtime_plan(100, {100: 0, 101: 0}, False), (True, False, []))

    def test_nothing_to_do_when_it_is_set(self):
        self.assertEqual(guard.realtime_plan(100, {100: 2, 101: 0}, False), (False, False, []))

    def test_threads_that_inherited_it_are_put_back(self):
        self.assertEqual(guard.realtime_plan(100, {100: 2, 101: 2, 102: 1, 103: 0}, False), (False, False, [101, 102]))

    def test_the_off_file_puts_the_main_thread_back(self):
        self.assertEqual(guard.realtime_plan(100, {100: 2, 101: 2}, True), (False, True, [101]))
        self.assertEqual(guard.realtime_plan(100, {100: 0}, True), (False, False, []))

    def test_no_main_thread_no_change(self):
        self.assertEqual(guard.realtime_plan(100, {}, False), (False, False, []))


if __name__ == "__main__":
    unittest.main()
