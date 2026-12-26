"""The Codex usage budget of codex-run.py: 20 points of the weekly limit a day and 90% per weekly window, read from
Codex's session logs. Every log here is a fake one in a temporary folder (the real ~/.codex is never read), the clock is
injected, and the only Codex process is fake_codex.py."""
import importlib.util
import io
import json
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
SCRIPT = TESTS.parent / "codex-run.py"
FAKE_CODEX = TESTS / "fake_codex.py"
spec = importlib.util.spec_from_file_location("codex_run", SCRIPT)
cr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cr)

T0 = 1_796_000_000.0  # a fixed instant (December 2026)
DAY = 86400
WEEK = 7 * DAY
RESETS = T0 + 3 * DAY  # the weekly window of these tests ends three days after T0
DAYSTART = datetime.fromtimestamp(T0).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()  # local midnight of T0
LUNA_CACHE = {"models": [{"slug": "gpt-6-luna", "visibility": "list", "supported_reasoning_levels": [{"effort": "high"}]}]}


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


class BudgetCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="codex-budget-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.sessions = self.tmp / "sessions"
        self.sessions.mkdir()
        self.clock = [T0]
        for p in (mock.patch.multiple(cr, JOBS_DIR=self.tmp / "jobs", HOME=self.tmp / "home", MODELS_CACHE=self.tmp / "models_cache.json",
                                      POLL_SECONDS=0.01),
                  mock.patch.object(cr, "now", lambda: self.clock[0]),
                  mock.patch.dict("os.environ", {"CODEX_RUN_SESSIONS_DIR": str(self.sessions)})):
            p.start()
            self.addCleanup(p.stop)
        (self.tmp / "jobs").mkdir()
        (self.tmp / "models_cache.json").write_text(json.dumps(LUNA_CACHE), encoding="utf-8")
        (self.tmp / "prompt.md").write_text("do the task", encoding="utf-8")
        (self.tmp / "work").mkdir()
        self.log_count = 0

    def log(self, used, resets=RESETS, at=None, window=10080, limit_id="codex", primary=None):
        """A session log with one token_count record of the given weekly usage."""
        self.log_count += 1
        at = T0 if at is None else at
        limits = {"limit_id": limit_id, "primary": primary or {"used_percent": 99.0, "window_minutes": 300, "resets_at": at + 100},
                  "secondary": {"used_percent": used, "window_minutes": window, "resets_at": resets}}
        record = {"timestamp": iso(at), "type": "event_msg", "payload": {"type": "token_count", "info": None, "rate_limits": limits}}
        path = self.sessions / "2026" / "12" / "01" / f"rollout-{self.log_count:03d}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"type": "session_meta"}) + "\n" + json.dumps(record) + "\n", encoding="utf-8")
        return path

    def run_main(self, *argv):
        """(exit code, stdout, stderr) of the command line through main()."""
        out, err, code = io.StringIO(), io.StringIO(), 0
        with mock.patch.object(sys, "argv", ["codex-run.py", *argv]), redirect_stdout(out), redirect_stderr(err):
            try:
                cr.main()
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
        return code, out.getvalue(), err.getvalue()

    def start(self, *extra):
        return self.run_main("start", "--model", "luna", "--effort", "high", "--prompt-file", str(self.tmp / "prompt.md"),
                             "--cwd", str(self.tmp / "work"), *extra)

    def jobs(self):
        return [p for p in (self.tmp / "jobs").iterdir()]


class DayStartTest(BudgetCase):
    """Usage spent before the first check of the day counts: the baseline comes from the logs, not from the first check."""

    def test_usage_before_the_first_check_of_the_day_is_counted(self):
        self.log(40.0, at=DAYSTART - 600)  # 23:50 yesterday
        self.log(62.0, at=T0)  # today, no codex-run check happened before
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("today", err)
        status = cr.budget_status()
        self.assertEqual((status["day_baseline_percent"], status["today_used_percent"]), (40.0, 22.0))

    def test_a_window_that_began_today_has_baseline_zero(self):
        self.log(60.0, resets=RESETS - WEEK, at=DAYSTART - 600)  # the previous window
        self.log(3.0, at=T0)
        status = cr.budget_status()
        self.assertEqual((status["day_baseline_percent"], status["today_used_percent"]), (0.0, 3.0))

    def test_a_stale_cache_file_is_not_the_source(self):
        cr.write_json(cr.budget_file(), {"day": cr.datetime.fromtimestamp(T0).strftime("%Y-%m-%d"), "baseline": 52.0,
                                         "last_used": 52.0, "resets_at": RESETS})
        self.log(40.0, at=DAYSTART - 600)
        self.log(52.0, at=T0)
        self.assertEqual(cr.budget_status()["today_used_percent"], 12.0)


class WeeklyCapTest(BudgetCase):
    def test_refuses_at_ninety_percent_and_creates_no_job(self):
        self.log(90.0)
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("weekly", err)
        self.assertEqual(self.jobs(), [])

    def test_below_the_cap_the_weekly_rule_does_not_refuse(self):
        self.log(89.0, at=DAYSTART - 600)
        self.log(89.9)
        self.assertIsNone(cr.budget_refusal(mock.Mock(budget_unknown_ok=False)))

    def test_reply_is_refused_too(self):
        self.log(95.0)
        code, out, err = self.run_main("reply", "somejob", "--prompt-file", str(self.tmp / "prompt.md"))
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)

    def test_json_refusal_has_its_own_error_code_and_the_numbers(self):
        self.log(95.0)
        code, out, err = self.start("--json")
        reply = json.loads(out)
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertEqual((reply["ok"], reply["error"]["code"], reply["error"]["reason"]), (False, "budget_refused", "weekly_cap"))
        self.assertEqual(reply["error"]["budget"]["window_used_percent"], 95.0)
        self.assertEqual(self.jobs(), [])


class DailyCapTest(BudgetCase):
    def test_twenty_points_since_the_start_of_the_day_refuse(self):
        self.log(20.0, at=DAYSTART - 600)
        self.log(20.0)
        self.assertIsNone(cr.budget_refusal(mock.Mock(budget_unknown_ok=False)))  # baseline 20 recorded
        self.log(39.9, at=T0 + 60)
        self.clock[0] = T0 + 60
        self.assertIsNone(cr.budget_refusal(mock.Mock(budget_unknown_ok=False)))
        self.log(40.0, at=T0 + 120)
        self.clock[0] = T0 + 120
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("today", err)
        self.assertEqual(self.jobs(), [])

    def test_the_baseline_belongs_to_the_local_day(self):
        self.log(20.0, at=DAYSTART - 600)
        self.log(45.0, at=T0 + 60)
        self.clock[0] = T0 + 60
        self.assertEqual(cr.budget_refusal(mock.Mock())[0], "daily_cap")
        # the next local day: the newest record before its midnight (45) is the baseline, so the 25 points of yesterday
        # no longer count
        self.clock[0] = DAYSTART + DAY + 3600
        self.assertIsNone(cr.budget_refusal(mock.Mock()))
        self.assertEqual(cr.read_json(cr.budget_file())["baseline"], 45.0)

    def test_a_new_weekly_window_has_baseline_zero(self):
        self.log(60.0, at=DAYSTART - 600)
        self.clock[0] = T0 + 60
        self.log(2.0, resets=RESETS + WEEK, at=T0 + 60)  # the window rolled over and usage restarted at 2%
        status = cr.budget_status()
        self.assertEqual((status["day_baseline_percent"], status["today_used_percent"]), (0.0, 2.0))

    def test_a_usage_drop_in_the_same_window_counts_as_zero_today(self):
        self.log(60.0, at=DAYSTART - 600)
        self.log(5.0, at=T0 + 60)
        self.clock[0] = T0 + 60
        status = cr.budget_status()
        self.assertEqual((status["window_used_percent"], status["today_used_percent"]), (5.0, 0.0))

    def test_an_ended_window_counts_as_unused_until_codex_writes_a_new_record(self):
        self.log(95.0, resets=T0 - 60)  # the only record is from the window that ended a minute ago
        status = cr.budget_status()
        self.assertEqual(status["window_used_percent"], 0.0)
        self.assertGreater(status["window_resets_at"], T0)
        self.assertIsNone(cr.budget_refusal(mock.Mock()))


class UnreadableUsageTest(BudgetCase):
    def test_no_logs_fails_closed(self):
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("cannot be read", err)
        self.assertEqual(self.jobs(), [])

    def test_a_log_without_a_weekly_record_fails_closed(self):
        path = self.sessions / "rollout-x.jsonl"
        path.write_text("not json\n" + json.dumps({"payload": {"rate_limits": {"limit_id": "codex", "secondary": None}}}) + "\n", encoding="utf-8")
        code, out, err = self.start("--json")
        self.assertEqual((code, json.loads(out)["error"]["reason"]), (cr.BUDGET_EXIT_CODE, "unreadable"))

    def test_another_limit_id_is_not_the_codex_weekly_window(self):
        self.log(5.0, limit_id="codex_other")
        self.assertEqual(self.start()[0], cr.BUDGET_EXIT_CODE)

    def test_unreadable_refusal_names_the_refresh_command(self):
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("budget --refresh", err)

    def test_the_unknown_ok_flag_no_longer_exists(self):
        code, out, err = self.start("--budget-unknown-ok")
        self.assertEqual(code, 2)  # argparse: unrecognized arguments
        self.assertIn("unrecognized arguments", err)
        self.assertEqual(self.jobs(), [])


class NewestRecordTest(BudgetCase):
    def test_the_newest_record_by_timestamp_wins_across_logs(self):
        self.log(40.0, at=T0 - 600)
        self.log(12.0, at=T0 - 60)
        self.log(30.0, at=T0 - 3000)
        self.assertEqual(cr.read_weekly_usage()["used_percent"], 12.0)

    def test_the_last_record_of_a_log_wins(self):
        path = self.log(10.0, at=T0 - 600)
        later = {"timestamp": iso(T0 - 10), "payload": {"rate_limits": {"limit_id": "codex", "secondary": {
            "used_percent": 17.0, "window_minutes": 10080, "resets_at": RESETS}}}}
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(later) + "\n")
        self.assertEqual(cr.read_weekly_usage()["used_percent"], 17.0)


class WeeklyWindowTest(BudgetCase):
    """The seven-day window is the budget whether Codex writes it as `primary` or `secondary`; other windows and other
    limit IDs are not the budget."""

    def write_limits(self, limits, at=T0):
        record = {"timestamp": iso(at), "type": "event_msg", "payload": {"type": "token_count", "info": None, "rate_limits": limits}}
        path = self.sessions / "2026" / "12" / "01" / f"rollout-raw-{self.log_count:03d}.jsonl"
        self.log_count += 1
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record) + "\n", encoding="utf-8")

    def test_a_seven_day_window_in_primary_is_the_weekly_window(self):
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 17.0, "window_minutes": 10080, "resets_at": RESETS},
                           "secondary": None})
        usage = cr.read_weekly_usage()
        self.assertEqual((usage["used_percent"], usage["resets_at"], usage["window_minutes"]), (17.0, RESETS, 10080))

    def test_a_legacy_secondary_without_window_minutes_is_the_weekly_window(self):
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 99.0, "window_minutes": 300, "resets_at": T0 + 100},
                           "secondary": {"used_percent": 21.0, "resets_at": RESETS}})
        self.assertEqual(cr.read_weekly_usage()["used_percent"], 21.0)

    def test_a_primary_without_window_minutes_is_not_the_weekly_window(self):
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 21.0, "resets_at": RESETS}, "secondary": None})
        self.assertIsNone(cr.read_weekly_usage())

    def test_a_short_window_in_secondary_is_rejected(self):
        self.write_limits({"limit_id": "codex", "primary": None,
                           "secondary": {"used_percent": 45.0, "window_minutes": 300, "resets_at": T0 + 100}})
        self.assertIsNone(cr.read_weekly_usage())

    def test_the_seven_day_window_is_used_when_the_short_one_is_in_primary(self):
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 99.0, "window_minutes": 300, "resets_at": T0 + 100},
                           "secondary": {"used_percent": 30.0, "window_minutes": 10080, "resets_at": RESETS}})
        self.assertEqual(cr.read_weekly_usage()["used_percent"], 30.0)

    def test_another_limit_id_with_a_seven_day_primary_is_ignored(self):
        self.write_limits({"limit_id": "codex_other", "primary": {"used_percent": 5.0, "window_minutes": 10080, "resets_at": RESETS},
                           "secondary": None})
        self.assertIsNone(cr.read_weekly_usage())

    def test_the_newest_record_wins_whichever_slot_holds_the_week(self):
        self.log(55.0, at=T0 - 3600)  # an older record: the weekly window in secondary
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 0.0, "window_minutes": 10080, "resets_at": RESETS + WEEK},
                           "secondary": None}, at=T0 - 60)
        usage = cr.read_weekly_usage()
        self.assertEqual((usage["used_percent"], usage["resets_at"]), (0.0, RESETS + WEEK))

    def test_a_new_reset_in_primary_clears_the_daily_baseline(self):
        self.log(55.0, at=DAYSTART - 600)  # yesterday, in the window that was reset by hand
        self.write_limits({"limit_id": "codex", "primary": {"used_percent": 0.0, "window_minutes": 10080, "resets_at": RESETS + WEEK},
                           "secondary": None}, at=T0 + 60)
        self.clock[0] = T0 + 60
        status = cr.budget_status()
        self.assertEqual((status["window_used_percent"], status["day_baseline_percent"], status["today_used_percent"]), (0.0, 0.0, 0.0))
        self.assertIsNone(cr.budget_refusal(mock.Mock()))


class BudgetCommandTest(BudgetCase):
    def test_text_output_shows_window_today_and_reset(self):
        self.log(34.0, at=DAYSTART - 600)
        self.log(34.0)
        code, out, err = self.run_main("budget")
        self.assertEqual(code, 0, err)
        self.assertIn("34% used of the 90% cap", out)
        self.assertIn("0 of 20 points used, 20 left", out)
        self.assertIn(datetime.fromtimestamp(RESETS).strftime("%Y-%m-%d %H:%M"), out)

    def test_json_output(self):
        self.log(34.0, at=DAYSTART - 600)
        self.log(38.5, at=T0 + 60)
        self.clock[0] = T0 + 60
        code, out, err = self.run_main("budget", "--json")
        reply = json.loads(out)
        b = reply["budget"]
        self.assertEqual((code, reply["ok"], reply["command"], reply["version"]), (0, True, "budget", cr.JSON_INTERFACE_VERSION))
        self.assertEqual((b["window_used_percent"], b["today_used_percent"], b["window_remaining_percent"], b["today_remaining_percent"]),
                         (38.5, 4.5, 51.5, 15.5))
        self.assertEqual(b["window_resets_at"], RESETS)

    def test_unreadable_usage_is_an_error_with_the_budget_exit_code(self):
        code, out, err = self.run_main("budget", "--json")
        self.assertEqual((code, json.loads(out)["error"]["code"]), (cr.BUDGET_EXIT_CODE, "budget_unreadable"))


def codex_program(directory):
    """A program that stands in for `codex`: it runs fake_codex.py with the arguments it was given."""
    if sys.platform == "win32":
        program = directory / "codex-test-program.cmd"
        program.write_text(f'@echo off\r\n"{sys.executable}" -I "{FAKE_CODEX}" %*\r\n', encoding="utf-8")
    else:
        program = directory / "codex-test-program"
        program.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I "{FAKE_CODEX}" "$@"\n', encoding="utf-8")
        program.chmod(0o755)
    return program


class RefreshTest(BudgetCase):
    """`budget --refresh` after a limit reset by hand: the newest record is stale, the fake codex writes a fresh one."""

    def setUp(self):
        super().setUp()
        self.program = codex_program(self.tmp)
        self.args_file = self.tmp / "args.json"
        self.stale = self.log(94.0, at=T0 - 3600)

    def fake_writes(self, used, at):
        record = {"timestamp": iso(at), "type": "event_msg", "payload": {"type": "token_count", "rate_limits": {
            "limit_id": "codex", "secondary": {"used_percent": used, "window_minutes": 10080, "resets_at": RESETS}}}}
        env = {"FAKE_CODEX_ROLLOUT": json.dumps({"file": str(self.sessions / "2026" / "12" / "01" / "rollout-fresh.jsonl"), "record": record}),
               "FAKE_CODEX_ARGS_FILE": str(self.args_file)}
        return mock.patch.dict("os.environ", env)

    def refresh(self, *extra):
        return self.run_main("budget", "--refresh", "--codex-path", str(self.program), *extra)

    def test_the_refusal_names_the_refresh_command(self):
        code, out, err = self.start()
        self.assertEqual(code, cr.BUDGET_EXIT_CODE)
        self.assertIn("budget --refresh", err)

    def test_refresh_picks_up_the_fresh_record_and_a_start_then_passes(self):
        with mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["medium", "high"])), self.fake_writes(3.0, T0 - 5):
            code, out, err = self.refresh("--json")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["budget"]["window_used_percent"], 3.0)
        call = json.loads(self.args_file.read_text(encoding="utf-8"))
        args = call["args"]
        self.assertEqual((args[args.index("-m") + 1], "sandbox_mode=read-only" in args, "model_reasoning_effort=medium" in args),
                         ("gpt-6-luna", True, True))
        self.assertIn("--skip-git-repo-check", args)
        self.assertNotEqual(Path(call["cwd"]).resolve(), self.tmp / "work")
        self.assertFalse(Path(call["cwd"]).exists())  # the empty working folder is removed again
        with mock.patch.object(cr, "spawn_supervisor"), mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["high"])):
            code, out, err = self.start()
        self.assertEqual(code, 0, err)

    def test_a_second_refresh_within_ten_minutes_is_refused_and_calls_nothing(self):
        with mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["high"])), self.fake_writes(3.0, T0 - 5):
            self.assertEqual(self.refresh()[0], 0)
            self.args_file.unlink()
            self.clock[0] = T0 + 599
            code, out, err = self.refresh("--json")
            self.assertEqual(code, cr.BUDGET_EXIT_CODE)
            self.assertIn("10 minutes", json.loads(out)["error"]["message"])
            self.assertFalse(self.args_file.exists())
            self.clock[0] = T0 + 601
            self.assertEqual(self.refresh()[0], 0)
            self.assertTrue(self.args_file.exists())

    def test_nothing_refreshes_by_itself(self):
        with mock.patch.object(cr, "resolve_model", return_value=("gpt-6-luna", ["high"])), self.fake_writes(3.0, T0 - 5):
            self.start()
            self.run_main("budget")
        self.assertFalse(self.args_file.exists())


class UnderBudgetTest(BudgetCase):
    def test_start_proceeds_and_the_job_runs_to_done_with_a_fake_codex(self):
        self.log(6.0, at=DAYSTART - 600)
        self.log(12.0)
        real_command = cr.Supervisor.command

        def fake_command(sup, resume_text=None):
            cmd, stdin_text = real_command(sup, resume_text)
            return [sys.executable, "-I", str(FAKE_CODEX)] + cmd[1:], stdin_text

        with mock.patch.object(cr, "spawn_supervisor") as spawn, mock.patch.object(cr.Supervisor, "command", fake_command):
            code, out, err = self.start("--json")
            self.assertEqual((code, json.loads(out)["ok"]), (0, True), err)
            job_dir = spawn.call_args.args[0]
            cr.Supervisor(job_dir).run()
        self.assertEqual(cr.read_json(job_dir / "state.json")["status"], "done")


class OverCapTest(BudgetCase):
    """--over-cap is the owner's explicit consent to exceed the script's own caps; without it nothing changes."""

    def finished_job(self):
        job = "20261201-000000-abcd"
        d = self.tmp / "jobs" / job
        d.mkdir()
        cr.write_json(d / "state.json", {"job": job, "status": "limit", "session_id": "s1", "notes": [], "created": T0})
        return job, d

    def reply(self, job, *extra):
        with mock.patch.object(cr, "spawn_supervisor"), mock.patch.object(cr, "cmd_wait"):
            return self.run_main("reply", job, "--prompt-file", str(self.tmp / "prompt.md"), *extra)

    def start_over(self, *extra):
        with mock.patch.object(cr, "spawn_supervisor"):
            return self.start(*extra)

    def test_without_the_flag_the_daily_cap_refuses(self):
        self.log(20.0, at=DAYSTART - 600)
        self.log(45.0)
        self.assertEqual(self.start()[0], cr.BUDGET_EXIT_CODE)
        self.assertEqual(self.jobs(), [])

    def test_the_flag_lets_a_new_job_past_the_daily_cap_and_records_it(self):
        self.log(20.0, at=DAYSTART - 600)
        self.log(45.0)
        code, out, err = self.start_over("--over-cap")
        self.assertEqual(code, 0, err)
        (d,) = self.jobs()
        st = cr.read_json(d / "state.json")
        self.assertIs(st["over_cap"], True)
        self.assertEqual(sum(cr.OVER_CAP_NOTE in n for n in st["notes"]), 1)

    def test_the_flag_lets_a_new_job_past_the_weekly_cap(self):
        self.log(95.0)
        self.assertEqual(self.start_over("--over-cap")[0], 0)
        self.assertEqual(len(self.jobs()), 1)

    def test_a_job_started_under_the_caps_has_no_over_cap_record(self):
        self.log(6.0, at=DAYSTART - 600)
        self.log(12.0)
        self.start_over()
        (d,) = self.jobs()
        self.assertNotIn("over_cap", cr.read_json(d / "state.json"))

    def test_reply_is_refused_over_the_weekly_cap_without_the_flag(self):
        self.log(95.0)
        job, d = self.finished_job()
        self.assertEqual(self.reply(job)[0], cr.BUDGET_EXIT_CODE)
        self.assertNotIn("over_cap", cr.read_json(d / "state.json"))

    def test_reply_with_the_flag_passes_the_weekly_and_daily_caps_and_records_it(self):
        self.log(20.0, at=DAYSTART - 600)
        self.log(95.0)
        job, d = self.finished_job()
        code, out, err = self.reply(job, "--over-cap")
        self.assertEqual(code, 0, err)
        st = cr.read_json(d / "state.json")
        self.assertEqual((st["status"], st["over_cap"]), ("starting", True))
        self.assertEqual(sum(cr.OVER_CAP_NOTE in n for n in st["notes"]), 1)

    def test_unreadable_usage_still_refuses_with_the_flag(self):
        self.assertEqual(self.start("--over-cap")[0], cr.BUDGET_EXIT_CODE)


if __name__ == "__main__":
    unittest.main()
