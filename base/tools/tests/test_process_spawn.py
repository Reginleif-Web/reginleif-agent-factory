"""Guard the hidden, ledgered process starter, the ledger sweep and the run guard of process-spawn.py."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SPAWN = Path(__file__).resolve().parents[1] / "process-spawn.py"
SPEC = importlib.util.spec_from_file_location("process_spawn", SPAWN)
ps = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ps)

Row = ps.ProcessRow
# Fixed fake clock: every ledger entry below starts at STARTED and the table is read at STARTED + a few seconds.
STARTED = 1_700_000_000_000  # a fixed instant in the past, so entries are never "from the future" for the real clock
NOW = STARTED + 5000
OWN_PID = os.getpid()
# Process lifetime bound for the real child processes these tests start.
CHILD_SECONDS = 30
WAIT_SECONDS = 20


def entry(pid, owner=1, started=STARTED, command="cmd"):
    return {"pid": pid, "startedAtMs": started, "owner": owner, "command": command}


class FakeTable:
    def __init__(self, *rows):
        self.rows = list(rows)

    def __call__(self):
        return list(self.rows)


class Killed:
    def __init__(self):
        self.pids = []

    def __call__(self, pid):
        self.pids.append(pid)


class LedgerCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.ledger = str(Path(self.temp.name) / "ledger.jsonl")

    def write_ledger(self, *entries):
        with open(self.ledger, "w", encoding="utf-8") as handle:
            for item in entries:
                handle.write(json.dumps(item) + "\n")


class HiddenFlagTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows creation flags")
    def test_windows_always_adds_create_no_window_and_keeps_caller_flags(self):
        flags = ps.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP | 0x01000000 | 0x4
        for given in (0, subprocess.CREATE_NEW_PROCESS_GROUP, 0x01000000 | 0x4):
            seen = ps._hidden({"creationflags": given})
            self.assertTrue(seen["creationflags"] & ps.CREATE_NO_WINDOW)
            self.assertEqual(seen["creationflags"] & given, given)
        self.assertTrue(ps._hidden({})["creationflags"] & ps.CREATE_NO_WINDOW)
        self.assertEqual(ps._hidden({"creationflags": flags})["creationflags"], flags)

    @unittest.skipUnless(os.name == "nt", "Windows STARTUPINFO")
    def test_detached_process_also_gets_a_hidden_startupinfo(self):
        seen = ps._hidden({"creationflags": ps.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP})
        self.assertTrue(seen["creationflags"] & ps.CREATE_NO_WINDOW)
        self.assertTrue(seen["creationflags"] & ps.DETACHED_PROCESS)
        self.assertTrue(seen["startupinfo"].dwFlags & ps.STARTF_USESHOWWINDOW)
        self.assertEqual(seen["startupinfo"].wShowWindow, ps.SW_HIDE)
        self.assertNotIn("startupinfo", ps._hidden({"creationflags": 0}))

    def test_other_platforms_pass_the_arguments_through(self):
        with mock.patch.object(ps.os, "name", "posix"):
            self.assertEqual(ps._hidden({"creationflags": 0, "cwd": "x"}), {"creationflags": 0, "cwd": "x"})

    def test_popen_hands_the_hidden_arguments_to_subprocess(self):
        with mock.patch.object(ps.subprocess, "Popen") as popen:
            popen.return_value.pid = 4
            ps.popen(["tool"], cwd="here")
        args, kwargs = popen.call_args
        self.assertEqual(args[0], ["tool"])
        self.assertEqual(kwargs["cwd"], "here")
        if os.name == "nt":
            self.assertTrue(kwargs["creationflags"] & ps.CREATE_NO_WINDOW)


class LedgerRecordingTests(LedgerCase):
    def start(self, **kwargs):
        with mock.patch.dict(os.environ, {ps.LEDGER_ENV: self.ledger}):
            proc = ps.popen([sys.executable, "-I", "-c", "import time; time.sleep(%d)" % CHILD_SECONDS],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kwargs)
        self.addCleanup(proc.wait)
        self.addCleanup(proc.kill)
        return proc

    def test_each_started_process_is_one_json_line(self):
        before = int(__import__("time").time() * 1000)
        proc = self.start()
        after = int(__import__("time").time() * 1000)
        lines = Path(self.ledger).read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 1)
        data = json.loads(lines[0])
        self.assertEqual(set(data), {"pid", "startedAtMs", "owner", "command"})
        self.assertEqual(data["pid"], proc.pid)
        self.assertEqual(data["owner"], os.getpid())
        self.assertTrue(before <= data["startedAtMs"] <= after)
        self.assertIn("time.sleep", data["command"])

    def test_an_explicit_env_without_the_ledger_variable_still_reaches_the_child(self):
        env = {key: value for key, value in os.environ.items() if key != ps.LEDGER_ENV}
        with mock.patch.dict(os.environ, {ps.LEDGER_ENV: self.ledger}):
            done = ps.run([sys.executable, "-I", "-c", "import os; print(os.environ['%s'])" % ps.LEDGER_ENV],
                          env=env, capture_output=True, text=True, cwd=self.temp.name)
        self.assertEqual(done.stdout.strip(), self.ledger)

    def test_nothing_is_written_without_the_variable(self):
        with mock.patch.dict(os.environ):
            os.environ.pop(ps.LEDGER_ENV, None)
            ps.run([sys.executable, "-I", "-c", "pass"])
        self.assertFalse(Path(self.ledger).exists())

    def test_an_unwritable_ledger_never_fails_the_start(self):
        with mock.patch.dict(os.environ, {ps.LEDGER_ENV: str(Path(self.temp.name) / "missing-dir" / "ledger")}):
            self.assertEqual(ps.run([sys.executable, "-I", "-c", "pass"]).returncode, 0)

    def test_run_captures_checks_and_times_out_like_subprocess_run(self):
        done = ps.run([sys.executable, "-I", "-c", "import sys; sys.stdout.write(sys.stdin.read().upper())"],
                      input="abc", capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stdout), (0, "ABC"))
        with self.assertRaises(subprocess.CalledProcessError):
            ps.run([sys.executable, "-I", "-c", "import sys; sys.exit(3)"], check=True)
        with self.assertRaises(subprocess.TimeoutExpired):
            ps.run([sys.executable, "-I", "-c", "import time; time.sleep(%d)" % CHILD_SECONDS], timeout=0.5)
        self.assertEqual(ps.check_output([sys.executable, "-I", "-c", "print('x')"], text=True).strip(), "x")

    def test_torn_and_foreign_lines_are_skipped(self):
        Path(self.ledger).write_text('{"pid": 1, "startedAtMs": 2, "owner": 3, "command": "a"}\nnot json\n{"pid": "x"}\n{"pid": 5',
                                     encoding="utf-8")
        self.assertEqual([item["pid"] for item in ps.read_ledger(self.ledger)], [1])


class SweepTests(LedgerCase):
    def sweep(self, rows, owner=None):
        killed = Killed()
        result = ps.sweep(self.ledger, owner=owner, table=FakeTable(*rows), kill=killed, now=lambda: NOW)
        self.assertEqual(result, killed.pids)
        return killed.pids

    def test_a_live_recorded_process_is_killed(self):
        self.write_ledger(entry(100))
        self.assertEqual(self.sweep([Row(100, 1, STARTED - 50, "a.exe", "a")]), [100])

    def test_a_child_that_leaves_a_child_alive_is_closed_leaf_first(self):
        self.write_ledger(entry(100))
        rows = [Row(100, 1, STARTED - 50, "a.exe", ""), Row(101, 100, STARTED + 10, "b.exe", ""),
                Row(102, 101, STARTED + 20, "c.exe", ""), Row(103, 100, STARTED + 15, "d.exe", "")]
        killed = self.sweep(rows)
        self.assertEqual(set(killed), {100, 101, 102, 103})
        self.assertLess(killed.index(102), killed.index(101))
        self.assertLess(killed.index(101), killed.index(100))
        self.assertLess(killed.index(103), killed.index(100))

    def test_a_reused_pid_created_later_is_never_killed_with_its_children(self):
        self.write_ledger(entry(100))
        rows = [Row(100, 1, STARTED + ps.CREATED_AFTER_START_TOLERANCE_MS + 1, "other.exe", ""),
                Row(101, 100, STARTED + ps.CREATED_AFTER_START_TOLERANCE_MS + 5, "child.exe", "")]
        self.assertEqual(self.sweep(rows), [])

    def test_the_clock_tolerance_boundaries(self):
        self.write_ledger(entry(100), entry(200))
        rows = [Row(100, 1, STARTED + ps.CREATED_AFTER_START_TOLERANCE_MS, "a.exe", ""),
                Row(200, 1, STARTED - ps.CREATED_BEFORE_START_LIMIT_MS, "b.exe", "")]
        self.assertEqual(sorted(self.sweep(rows)), [100, 200])
        self.write_ledger(entry(100), entry(200))
        rows = [Row(100, 1, STARTED + ps.CREATED_AFTER_START_TOLERANCE_MS + 1, "a.exe", ""),
                Row(200, 1, STARTED - ps.CREATED_BEFORE_START_LIMIT_MS - 1, "b.exe", "")]
        self.assertEqual(self.sweep(rows), [])

    def test_a_pid_that_is_gone_is_left_alone(self):
        self.write_ledger(entry(100))
        self.assertEqual(self.sweep([Row(7, 1, STARTED, "x.exe", "")]), [])

    def test_a_child_created_before_its_parent_has_a_reused_ppid_and_is_left_alone(self):
        self.write_ledger(entry(100))
        rows = [Row(100, 1, STARTED, "a.exe", ""), Row(101, 100, STARTED - 5000, "old.exe", "")]
        self.assertEqual(self.sweep(rows), [100])

    def test_the_owner_filter_leaves_other_owners_entries_untouched(self):
        self.write_ledger(entry(100, owner=1), entry(200, owner=2))
        rows = [Row(100, 1, STARTED, "a.exe", ""), Row(200, 1, STARTED, "b.exe", "")]
        self.assertEqual(self.sweep(rows, owner=1), [100])
        self.assertEqual(sorted(self.sweep(rows)), [100, 200])

    def test_the_callers_own_process_and_its_ancestors_are_never_killed(self):
        self.write_ledger(entry(OWN_PID), entry(100))
        rows = [Row(100, 1, STARTED, "a.exe", ""), Row(OWN_PID, 100, STARTED + 1, "python.exe", ""),
                Row(300, OWN_PID, STARTED + 2, "kid.exe", "")]
        self.assertEqual(sorted(self.sweep(rows)), [300])

    def test_an_entry_from_the_future_is_ignored(self):
        self.write_ledger(entry(100, started=NOW + 10 * ps.CREATED_AFTER_START_TOLERANCE_MS))
        self.assertEqual(self.sweep([Row(100, 1, NOW + 10 * ps.CREATED_AFTER_START_TOLERANCE_MS, "a.exe", "")]), [])

    def test_a_missing_ledger_kills_nothing(self):
        self.assertEqual(self.sweep([Row(100, 1, STARTED, "a.exe", "")]), [])

    def test_kills_are_by_pid_numbers_only(self):
        self.write_ledger(entry(100))
        killed = Killed()
        ps.sweep(self.ledger, table=FakeTable(Row(100, 1, STARTED, "python.exe", "")), kill=killed, now=lambda: NOW)
        self.assertTrue(all(isinstance(pid, int) for pid in killed.pids))

    def test_kill_descendants_takes_the_children_of_one_pid_leaf_first(self):
        killed = Killed()
        rows = [Row(100, 1, STARTED, "a.exe", ""), Row(101, 100, STARTED + 1, "b.exe", ""),
                Row(102, 101, STARTED + 2, "c.exe", ""), Row(500, 1, STARTED, "z.exe", "")]
        self.assertEqual(ps.kill_descendants(100, table=FakeTable(*rows), kill=killed), [102, 101])

    def test_the_table_text_is_parsed(self):
        rows = ps.parse_table("4|0|0|System|\n10|4|1796142134465|a.exe|C:\\x.exe a|b\nbad line\n")
        self.assertEqual([(r.pid, r.ppid, r.created_ms, r.name, r.command) for r in rows],
                         [(4, 0, 0, "System", ""), (10, 4, 1796142134465, "a.exe", "C:\\x.exe a|b")])

    @unittest.skipUnless(os.name == "nt", "Windows process table")
    def test_the_real_table_lists_this_process_with_a_creation_time_in_the_past(self):
        rows = {row.pid: row for row in ps.read_process_table()}
        mine = rows[OWN_PID]
        self.assertLess(mine.created_ms, int(__import__("time").time() * 1000) + ps.CREATED_AFTER_START_TOLERANCE_MS)
        self.assertGreater(mine.created_ms, 0)


class GuardTests(LedgerCase):
    def guard(self, rows, windows=True, started=STARTED, sleep=None):
        self.aborted = []
        return ps.RunGuard(self.ledger, started, self.aborted.append, table=FakeTable(*rows),
                           sleep=sleep or (lambda seconds: None), windows=windows)

    def consoles(self, count, start=STARTED + 10, name="OpenConsole.exe", command="OpenConsole.exe -Embedding"):
        return [Row(1000 + i, 1, start + i, name, "%s #%d" % (command, i)) for i in range(count)]

    def test_aborts_above_the_window_bound_and_names_the_newest_command_line(self):
        guard = self.guard(self.consoles(ps.MAX_NEW_CONSOLE_WINDOWS + 1))
        message = guard.check()
        self.assertEqual(self.aborted, [message])
        self.assertIn("#%d" % ps.MAX_NEW_CONSOLE_WINDOWS, message)
        self.assertNotIn("#0", message)

    def test_does_nothing_at_the_window_bound(self):
        guard = self.guard(self.consoles(ps.MAX_NEW_CONSOLE_WINDOWS))
        self.assertIsNone(guard.check())
        self.assertEqual(self.aborted, [])

    def test_windows_opened_before_the_run_or_without_embedding_are_not_counted(self):
        rows = self.consoles(5, start=STARTED - 10_000) + self.consoles(5, command="OpenConsole.exe --server 0x1")
        self.assertIsNone(self.guard(rows).check())

    def test_aborts_above_the_conhost_bound(self):
        limit = ps.MAX_LIVE_STARTED + ps.MAX_NEW_CONSOLE_WINDOWS
        self.assertIsNone(self.guard(self.consoles(limit, name="conhost.exe", command="conhost.exe 0x4")).check())
        message = self.guard(self.consoles(limit + 1, name="conhost.exe", command="conhost.exe 0x4")).check()
        self.assertIn("conhost", message)
        self.assertIn("#%d" % limit, message)

    def ledger_rows(self, count):
        self.write_ledger(*[entry(2000 + i, command="recorded #%d" % i) for i in range(count)])
        return [Row(2000 + i, 1, STARTED + i, "p.exe", "recorded #%d" % i) for i in range(count)]

    def test_aborts_above_the_live_bound_naming_the_newest_command_line(self):
        message = self.guard(self.ledger_rows(ps.MAX_LIVE_STARTED + 1)).check()
        self.assertIn("recorded #%d" % ps.MAX_LIVE_STARTED, message)

    def test_does_nothing_at_the_live_bound(self):
        self.assertIsNone(self.guard(self.ledger_rows(ps.MAX_LIVE_STARTED)).check())
        self.assertEqual(self.aborted, [])

    def test_descendants_of_recorded_processes_count(self):
        rows = self.ledger_rows(1)
        rows += [Row(3000 + i, 2000, STARTED + 100 + i, "kid.exe", "kid #%d" % i) for i in range(ps.MAX_LIVE_STARTED)]
        self.assertIn("kid #%d" % (ps.MAX_LIVE_STARTED - 1), self.guard(rows).check())

    def test_does_nothing_on_other_platforms(self):
        guard = self.guard(self.consoles(ps.MAX_NEW_CONSOLE_WINDOWS + 10), windows=False)
        self.assertIsNone(guard.check())
        guard.start()
        self.assertIsNone(guard.thread)
        self.assertEqual(self.aborted, [])

    def test_an_unreadable_table_is_not_an_abort(self):
        def broken():
            raise OSError("no table")
        self.aborted = []
        guard = ps.RunGuard(self.ledger, STARTED, self.aborted.append, table=broken, windows=True)
        self.assertIsNone(guard.check())
        self.assertEqual(self.aborted, [])

    def test_the_loop_reads_every_interval_and_stops_after_an_abort(self):
        sleeps = []
        guard = self.guard(self.consoles(ps.MAX_NEW_CONSOLE_WINDOWS + 1), sleep=sleeps.append)
        guard.loop()
        self.assertEqual(sleeps, [ps.GUARD_INTERVAL_SECONDS])
        self.assertEqual(len(self.aborted), 1)

    def test_the_loop_keeps_going_while_within_bounds_until_stopped(self):
        sleeps = []
        guard = self.guard([])

        def sleep(seconds):
            sleeps.append(seconds)
            if len(sleeps) == 3:
                guard.stop()

        guard.sleep = sleep
        guard.loop()
        self.assertEqual(sleeps, [ps.GUARD_INTERVAL_SECONDS] * 3)
        self.assertEqual(self.aborted, [])

    def test_abort_run_reports_sweeps_kills_own_descendants_and_exits_nonzero(self):
        self.write_ledger(entry(100))
        rows = [Row(100, 1, STARTED, "a.exe", ""), Row(OWN_PID, 1, STARTED - 5, "python.exe", ""),
                Row(400, OWN_PID, STARTED + 1, "kid.exe", "")]
        killed, exits = Killed(), []
        with mock.patch.object(ps.sys, "stderr") as stderr:
            ps.abort_run("too many windows", self.ledger, table=FakeTable(*rows), kill=killed, exit_fn=exits.append)
        self.assertEqual(sorted(killed.pids), [100, 400])
        self.assertEqual(exits, [ps.GUARD_EXIT_CODE])
        self.assertIn("too many windows", "".join(call.args[0] for call in stderr.write.call_args_list))
        self.assertFalse(Path(self.ledger).exists())

    def test_the_live_bound_is_twice_the_measured_peak(self):
        self.assertEqual(ps.MAX_LIVE_STARTED, 2 * ps.MEASURED_PEAK_LIVE_STARTED)


if __name__ == "__main__":
    unittest.main()
