"""The interactive CLI of codex-run.py as callers use it today (prompt-path, start, reply, attach, wait, list, cancel):
text output, files written and the numbers that govern a job. The factory's switches and JSON interface must leave all of
this as it is; every expectation here was taken from the code before those changes and holds for it unchanged."""
import importlib.util
import io
import json
import re
import shutil
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "codex-run.py"
spec = importlib.util.spec_from_file_location("codex_run", SCRIPT)
cr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cr)

# The keys `start` writes into state.json of an interactive job; a job started without the factory switch has no others.
INTERACTIVE_STATE_KEYS = {"job", "line", "slug", "effort", "read_only", "cwd", "status", "created", "updated", "restarts", "notes"}
CREATED = 1_700_000_000.0  # a fixed instant: the digests print its local time


def clock(ts):
    return datetime.fromtimestamp(ts).strftime("%H:%M")


class CompatCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="codex-run-compat-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        patcher = mock.patch.multiple(cr, JOBS_DIR=self.tmp / "jobs", POLL_SECONDS=0.01)
        patcher.start()
        self.addCleanup(patcher.stop)
        (self.tmp / "jobs").mkdir()

    def make_job(self, name="job1", **fields):
        d = self.tmp / "jobs" / name
        d.mkdir()
        state = {"job": name, "line": "luna", "slug": "gpt-6-luna", "effort": "high", "read_only": False,
                 "cwd": str(self.tmp), "created": CREATED, "updated": CREATED, "restarts": 0, "notes": [],
                 "session_id": "session", "status": "running", "started": CREATED}
        state.update(fields)
        cr.write_json(d / "state.json", state)
        return d

    def capture(self, fn, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            fn(*args)
        return out.getvalue()


class ConstantsTest(unittest.TestCase):
    def test_numbers_that_govern_a_job(self):
        self.assertEqual(cr.MAX_RESTARTS, 3)
        self.assertEqual(cr.ORPHAN_SECONDS, 30 * 60)
        self.assertEqual(cr.KEEP_JOBS_DAYS, 14)
        self.assertEqual(cr.TERMINAL, ("done", "question", "blocked", "malformed", "cancelled", "orphaned", "limit"))
        self.assertEqual(cr.REPLY_STATUSES, ("done", "question", "blocked", "malformed", "limit"))


class CommandOutputTest(CompatCase):
    def test_prompt_path_prints_a_path_under_the_projects_tmp(self):
        out = self.capture(cr.cmd_prompt_path, mock.Mock(cwd=str(self.tmp)))
        self.assertRegex(out, r"codex-prompt-\d{8}-\d{6}-[0-9a-f]{8}\.md\n$")
        self.assertTrue(out.startswith(str(self.tmp / ".tmp")))

    def test_start_prints_the_job_and_the_wait_call_and_writes_the_interactive_files(self):
        prompt = self.tmp / "prompt.md"
        prompt.write_text("do the task\n", encoding="utf-8")
        args = mock.Mock(model="luna", effort="high", approved=False, prompt_file=str(prompt), cwd=str(self.tmp), read_only=True)
        with mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["high"])), mock.patch.object(cr, "spawn_supervisor") as spawn:
            out = self.capture(cr.cmd_start, args)
        job_dir = spawn.call_args.args[0]
        job = job_dir.name
        self.assertRegex(job, r"^\d{8}-\d{6}-[0-9a-f]{4}$")
        self.assertEqual(out, f"job {job} started: gpt-6-luna / high, cwd {self.tmp}\n\n(still running; call: wait {job})\n")
        state = cr.read_json(job_dir / "state.json")
        self.assertEqual(set(state), INTERACTIVE_STATE_KEYS)
        self.assertEqual((state["status"], state["line"], state["slug"], state["effort"], state["read_only"], state["restarts"], state["notes"]),
                         ("starting", "luna", "gpt-6-luna", "high", True, 0, []))
        self.assertEqual((job_dir / "prompt.md").read_text(encoding="utf-8"), "do the task" + cr.run_rules(windows=cr.os.name == "nt"))
        self.assertTrue((job_dir / "heartbeat").exists())
        self.assertEqual(sorted(p.name for p in job_dir.iterdir()), ["heartbeat", "prompt.md", "state.json"])

    def test_start_removes_a_worker_prompt_file_once_read(self):
        prompt = self.tmp / "codex-prompt-20260101-000000-abcd1234.md"
        prompt.write_text("x", encoding="utf-8")
        args = mock.Mock(model="luna", effort="high", approved=False, prompt_file=str(prompt), cwd=str(self.tmp), read_only=False)
        with mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["high"])), mock.patch.object(cr, "spawn_supervisor"):
            self.capture(cr.cmd_start, args)
        self.assertFalse(prompt.exists())

    def test_list_prints_one_line_per_job_and_no_jobs_when_the_folder_is_missing(self):
        self.make_job("job-a", status="done")
        self.make_job("job-b", status="running")
        (self.tmp / "jobs" / "job-c").mkdir()
        self.assertEqual(self.capture(cr.cmd_list, mock.Mock()),
                         f"job-a  done  gpt-6-luna/high  {self.tmp}\n"
                         f"job-b  running  gpt-6-luna/high  {self.tmp}\n"
                         "job-c  unknown (state unreadable or missing)\n")
        shutil.rmtree(self.tmp / "jobs")
        self.assertEqual(self.capture(cr.cmd_list, mock.Mock()), "no jobs\n")

    def test_wait_of_a_running_job_prints_the_progress_digest_and_the_wait_call(self):
        d = self.make_job(status="running", supervisor_pid=123)
        with mock.patch.object(cr, "pid_alive", return_value=True):
            out = self.capture(cr.cmd_wait, mock.Mock(job="job1", interval=0))
        minutes = int(time.time() - CREATED) // 60  # the job is as old as the fixed instant is far back
        self.assertEqual(out, f"codex job job1 · running · gpt-6-luna/high · {minutes} min"
                              f" · last activity {clock(CREATED)} · 0 commands since last check · restarts 0\n\n(still running; call: wait job1)\n")
        self.assertTrue((d / "heartbeat").exists())
        self.assertEqual((d / "digest_offset").read_text(), "0")

    def test_wait_of_a_finished_job_prints_the_report(self):
        d = self.make_job(status="done", ended=CREATED + 120, error=None)
        (d / "last.md").write_text("Result.\nSTATUS: done\nDone: - a\n", encoding="utf-8")
        out = self.capture(cr.cmd_wait, mock.Mock(job="job1", interval=0))
        self.assertEqual(out, f"codex job job1 · done · gpt-6-luna/high · 2 min · last activity {clock(CREATED)} · 0 commands since last check"
                              " · restarts 0\n\nResult.\nSTATUS: done\nDone: - a\n\n")

    def test_wait_of_a_limit_job_names_the_reset_and_the_reply_call(self):
        self.make_job(status="limit", ended=CREATED + 60, limit_reset="11:39 PM", error="usage limit reached")
        out = self.capture(cr.cmd_wait, mock.Mock(job="job1", interval=0))
        self.assertIn("usage limit (shared by all Codex models): resets at 11:39 PM; after the reset continue this job with reply: job1", out)

    def test_wait_of_a_missing_job_exits_with_the_error_text(self):
        with self.assertRaisesRegex(SystemExit, "ERROR: no job nope"):
            cr.cmd_wait(mock.Mock(job="nope", interval=0))

    def test_cancel_of_a_job_that_ends_prints_its_state(self):
        d = self.make_job(status="running", supervisor_pid=123)

        def end(_seconds):
            state = cr.read_json(d / "state.json")
            state.update(status="cancelled", ended=cr.now())
            cr.write_json(d / "state.json", state)

        with mock.patch.object(cr.time, "sleep", side_effect=end):
            out = self.capture(cr.cmd_cancel, mock.Mock(job="job1"))
        self.assertEqual(out, "job job1: cancelled\n")
        self.assertTrue((d / "cancel").exists())

    def test_reply_resumes_the_job_prints_it_and_then_waits(self):
        d = self.make_job(status="done", error="old", ended=CREATED)
        (d / "last.md").write_text("old report", encoding="utf-8")
        prompt = self.tmp / "answer.md"
        prompt.write_text("use option A\n", encoding="utf-8")
        with mock.patch.object(cr, "spawn_supervisor") as spawn, mock.patch.object(cr, "pid_alive", return_value=True):
            out = self.capture(cr.cmd_reply, mock.Mock(job="job1", prompt_file=str(prompt), interval=0))
        spawn.assert_called_once_with(d)
        self.assertTrue(out.startswith("job job1 resumed with the reply\ncodex job job1 · starting · "))
        self.assertTrue(out.endswith("\n\n(still running; call: wait job1)\n"))
        self.assertEqual((d / "reply.md").read_text(encoding="utf-8"), "use option A\n\nKeep the same rules and finish with the same report format.")
        self.assertFalse((d / "last.md").exists())
        state = cr.read_json(d / "state.json")
        self.assertEqual((state["status"], state["error"], state["ended"]), ("starting", None, None))
        self.assertEqual(set(state) - {"job", "line", "slug", "effort", "read_only", "cwd", "created", "updated", "restarts", "notes", "session_id", "status", "started", "error", "ended"}, set())


class RestartAndLimitsTest(CompatCase):
    def supervisor(self, **fields):
        d = self.make_job(status="starting", **fields)
        return d, cr.Supervisor(d)

    def test_a_crashing_codex_is_restarted_three_times_then_the_job_is_blocked(self):
        d, sup = self.supervisor()
        calls = []

        def crash(text):
            calls.append(text)
            return None, 1

        with mock.patch.object(sup, "run_once", side_effect=crash):
            sup.run()
        state = cr.read_json(d / "state.json")
        self.assertEqual(len(calls), 1 + cr.MAX_RESTARTS)
        self.assertEqual((state["status"], state["restarts"]), ("blocked", cr.MAX_RESTARTS))
        self.assertIn("process exited with code 1 without a final report", state["error"])
        self.assertEqual([n.split(" ", 1)[1] for n in state["notes"]][0].split(":")[0], "restart 1/3")

    def test_a_job_without_a_session_is_not_restarted(self):
        d = self.make_job(status="starting", session_id=None)
        sup = cr.Supervisor(d)
        with mock.patch.object(sup, "run_once", return_value=(None, 1)) as run_once:
            sup.run()
        self.assertEqual(run_once.call_count, 1)
        self.assertEqual(cr.read_json(d / "state.json")["status"], "blocked")

    def test_a_malformed_report_gets_one_follow_up_turn(self):
        d, sup = self.supervisor()
        prompts = []

        def run_once(text):
            prompts.append(text)
            (d / "last.md").write_text("bad" if len(prompts) == 1 else "STATUS: done", encoding="utf-8")
            sup.saw_turn_completed = True
            return None, 0

        with mock.patch.object(sup, "run_once", side_effect=run_once):
            sup.run()
        self.assertEqual(len(prompts), 2)
        self.assertEqual(cr.read_json(d / "state.json")["status"], "done")

    def test_an_orphaned_or_cancelled_job_ends_with_that_status_and_no_restart(self):
        for reason in ("orphaned", "cancelled"):
            with self.subTest(reason=reason):
                d = self.make_job(f"job-{reason}", status="starting")
                sup = cr.Supervisor(d)
                with mock.patch.object(sup, "run_once", return_value=(reason, 1)) as run_once:
                    sup.run()
                self.assertEqual(run_once.call_count, 1)
                self.assertEqual(cr.read_json(d / "state.json")["status"], reason)

    def test_the_orphan_check_uses_thirty_minutes_without_a_heartbeat(self):
        d, sup = self.supervisor(created=cr.now())
        (d / "heartbeat").touch()
        self.assertLess(sup.heartbeat_age(), 5)
        with mock.patch.object(cr, "now", return_value=cr.now() + cr.ORPHAN_SECONDS + 60):
            self.assertGreater(sup.heartbeat_age(), cr.ORPHAN_SECONDS)

    def test_cancel_waits_fifteen_seconds_then_kills_the_supervisor(self):
        d = self.make_job(status="running", supervisor_pid=4242)
        clock_values = iter([0, 5, 10, 16, 16])
        with mock.patch.object(cr, "now", side_effect=lambda: next(clock_values)), mock.patch.object(cr.time, "sleep"), \
                mock.patch.object(cr, "kill_pid") as kill, mock.patch.object(cr, "pid_alive", return_value=False):
            out = self.capture(cr.cmd_cancel, mock.Mock(job="job1"))
        kill.assert_called_once_with(4242)
        self.assertEqual(out, "job job1: cancelled\n")
        self.assertEqual(cr.read_json(d / "state.json")["status"], "cancelled")

    def test_cleanup_removes_terminal_jobs_older_than_fourteen_days_only(self):
        old = cr.now() - (cr.KEEP_JOBS_DAYS * 86400 + 60)
        recent = cr.now() - (cr.KEEP_JOBS_DAYS * 86400 - 3600)
        self.make_job("old-done", status="done", updated=old)
        self.make_job("recent-done", status="done", updated=recent)
        self.make_job("old-running", status="running", updated=old)
        cr.cleanup_old_jobs()
        self.assertEqual(sorted(p.name for p in (self.tmp / "jobs").iterdir()), ["old-running", "recent-done"])


if __name__ == "__main__":
    unittest.main()
