"""Tests for the per-project Codex judge of the reflection hook.

No test starts Codex or a model: the launcher is features/reflection/hooks/tests/fake_codex_run.py (it prints what the test says and
logs how it was called) and the Haiku/Sonnet pair (`ask`) is faked. No test sleeps.
"""
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

import fake_codex_run
from test_reflect import ProjectCase, REFLECT

FAKE_LAUNCHER = Path(__file__).with_name("fake_codex_run.py")
FEATURE = Path(__file__).resolve().parents[2] / "feature.json"
PAIR_OK = ({"verdict": "ok", "problems": []}, 0.01, "")
PROBLEM = {"kind": 3, "evidence": "[10:00:03] RESULT: 12 pass", "what": "claimed more than the run shows", "fix": "say what was run"}


def verdict_report(answer):
    """A Codex job's final report in the form the wrapper prompt asks for."""
    return ("STATUS: done\nDone:\n- VERDICT_JSON: " + json.dumps(answer) +
            "\nChanged files: none\nTests: none\nQuestions: none\nBlocked by: none\nRisks: none\n")


class CodexCase(ProjectCase):
    def setUp(self):
        super().setUp()
        self.calls = self.dir / "launcher-calls.jsonl"
        self.report = self.dir / "last.md"
        self.write_projects({"codex": [str(self.project)]})
        patcher = mock.patch.object(REFLECT, "CODEX_RUN", FAKE_LAUNCHER)
        patcher.start()
        self.addCleanup(patcher.stop)
        real_run = REFLECT.process_spawn.run

        def run(cmd, **kwargs):
            """A call of the launcher goes to the fake in process; any other command (git) runs for real."""
            if self.real_process or cmd[:3] != [sys.executable, "-I", str(FAKE_LAUNCHER)]:
                return real_run(cmd, **kwargs)
            self.assertIs(kwargs.get("stdin"), subprocess.DEVNULL)  # the hook's own stdin is not the launcher's
            if "wait" in cmd and self.wait_timeout:
                raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))
            text, code = fake_codex_run.handle(cmd[3:], json.loads(os.environ["FAKE_CODEX_RUN"]))
            return subprocess.CompletedProcess(cmd, code, text, "")

        patcher = mock.patch.object(REFLECT, "session_state", return_value="(none)")  # a git process per review is not what is tested
        patcher.start()
        self.addCleanup(patcher.stop)
        self.wait_timeout = False
        self.real_process = False
        patcher = mock.patch.object(REFLECT.process_spawn, "run", side_effect=run)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.ask = mock.patch.object(REFLECT, "ask", return_value=PAIR_OK)
        self.ask_mock = self.ask.start()
        self.addCleanup(self.ask.stop)
        self.launcher(report=verdict_report({"verdict": "ok", "problems": []}))

    def write_projects(self, data):
        self.projects_file.write_text(json.dumps(data) if not isinstance(data, str) else data, encoding="utf-8")

    def launcher(self, report=None, status="done", final=True, start=None, start_exit=0, wait_exit=0, **state):
        """Set what the fake launcher answers; `report` is written as the job's last.md."""
        if report is not None:
            self.report.write_text(report, encoding="utf-8")
        job_state = {"status": status, "last_path": str(self.report) if report is not None else None, **state}
        spec = {"log": str(self.calls),
                "start": start if start is not None else {"version": 1, "ok": True, "command": "start", "job": "job-1", "state": {}},
                "start_exit": start_exit,
                "wait": {"version": 1, "ok": True, "command": "wait", "job": "job-1", "state": job_state, "final": final},
                "wait_exit": wait_exit}
        env = mock.patch.dict(os.environ, {"FAKE_CODEX_RUN": json.dumps(spec)})
        env.start()
        self.addCleanup(env.stop)

    def launcher_calls(self):
        return [json.loads(line) for line in self.calls.read_text(encoding="utf-8").splitlines()] if self.calls.is_file() else []

    def commands(self):
        return [call["argv"][0] for call in self.launcher_calls()]

    def log_entry(self):
        return json.loads(REFLECT.LOG_FILE.read_text(encoding="utf-8").splitlines()[-1])

    def review(self, cwd=None):
        payload = self.payload("Run the tests and report.", "The tests pass.")
        payload["cwd"] = cwd or str(self.project)
        return REFLECT.review(payload)

    def assert_pair_judged(self, cause):
        self.ask_mock.assert_called()
        entry = self.log_entry()
        self.assertEqual(entry["judge"], REFLECT.FIRST_MODEL)
        self.assertIn(cause, entry["codex_error"])


class JudgeSelectionTests(CodexCase):
    def test_a_session_inside_a_listed_project_is_judged_by_codex(self):
        _, answer = self.review()
        self.assertIsNone(answer)
        self.ask_mock.assert_not_called()
        self.assertEqual(self.log_entry()["judge"], "codex")
        self.assertEqual(self.commands(), ["start", "wait", "cleanup"])

    def test_a_session_outside_every_listed_project_keeps_the_pair(self):
        other = self.dir / "other"
        other.mkdir()
        self.review(cwd=str(other))
        self.assertEqual(self.commands(), [])
        self.assertEqual(self.log_entry()["judge"], REFLECT.FIRST_MODEL)
        self.assertNotIn("codex_error", self.log_entry())

    def test_a_nested_folder_of_a_listed_project_is_inside(self):
        nested = self.project / "Assets" / "Scripts"
        nested.mkdir(parents=True)
        self.review(cwd=str(nested))
        self.assertEqual(self.log_entry()["judge"], "codex")

    def test_a_sibling_that_only_shares_the_name_prefix_is_not_inside(self):
        sibling = Path(str(self.project) + "-2")
        sibling.mkdir()
        self.review(cwd=str(sibling))
        self.assertEqual(self.commands(), [])
        self.assertEqual(self.log_entry()["judge"], REFLECT.FIRST_MODEL)

    def test_slashes_in_the_list_and_the_session_cwd_may_differ(self):
        self.write_projects({"codex": [str(self.project).replace("\\", "/") + "/"]})
        self.review(cwd=str(self.project).replace("/", os.sep))
        self.assertEqual(self.log_entry()["judge"], "codex")

    @unittest.skipUnless(os.name == "nt", "path letter case is insignificant on Windows only")
    def test_letter_case_of_a_windows_path_does_not_matter(self):
        self.write_projects({"codex": [str(self.project).upper()]})
        self.review(cwd=str(self.project).lower())
        self.assertEqual(self.log_entry()["judge"], "codex")

    def test_no_project_file_means_the_pair_without_an_error(self):
        self.projects_file.unlink()
        self.review()
        self.assertEqual(self.log_entry()["judge"], REFLECT.FIRST_MODEL)
        self.assertNotIn("codex_error", self.log_entry())

    def test_a_file_without_the_codex_key_means_the_pair_without_an_error(self):
        self.write_projects({"other": []})
        self.review()
        self.assertEqual(self.commands(), [])
        self.assertNotIn("codex_error", self.log_entry())

    def test_a_malformed_file_falls_back_and_names_the_file(self):
        for broken in ("{not json", '{"codex": "E:/x"}', '{"codex": [1]}', '{"codex": [""]}', "[]"):
            with self.subTest(broken=broken):
                self.write_projects(broken)
                self.review()
                self.assert_pair_judged("reflection-projects.json is malformed")
        self.assertEqual(self.commands(), [])


class CodexAnswerTests(CodexCase):
    def test_the_job_is_read_only_terra_medium_inside_the_deadline_with_the_review_input(self):
        self.review()
        start = self.launcher_calls()[0]
        argv = start["argv"]
        self.assertEqual(argv[:2], ["start", "--json"])
        for flag in ("--factory", "--read-only"):
            self.assertIn(flag, argv)
        self.assertEqual(argv[argv.index("--model") + 1], REFLECT.CODEX_MODEL)
        self.assertEqual(argv[argv.index("--effort") + 1], REFLECT.CODEX_EFFORT)
        self.assertEqual((REFLECT.CODEX_MODEL, REFLECT.CODEX_EFFORT), ("terra", "medium"))
        self.assertEqual(Path(argv[argv.index("--cwd") + 1]), self.project)
        run_seconds = int(argv[argv.index("--run-seconds") + 1])
        self.assertLessEqual(run_seconds, REFLECT.CODEX_RUN_SECONDS)
        self.assertLessEqual(run_seconds + REFLECT.CALL_TIMEOUT, REFLECT.DEADLINE)
        for part in ("You review one turn", "RULES\n", "THIS TURN (review only this)", "FINAL MESSAGE\nThe tests pass.", "VERDICT_JSON"):
            self.assertIn(part, start["prompt"])
        self.assertFalse(list(REFLECT.TURNS_DIR.glob("codex-prompt-*")), "the prompt file must not outlive the review")

    def test_a_problem_wakes_with_the_shared_reason(self):
        self.launcher(report=verdict_report({"verdict": "problem", "problems": [PROBLEM]}))
        what, answer = self.review()
        self.assertTrue(what.startswith("codex: problem"), what)
        self.assertEqual([p["what"] for p in answer["problems"]], [PROBLEM["what"]])
        reason = REFLECT.reason(answer)
        self.assertTrue(reason.startswith(REFLECT.WAKE_MARKER))
        self.assertIn(PROBLEM["what"], reason)
        self.ask_mock.assert_not_called()
        entry = self.log_entry()
        self.assertEqual((entry["judge"], entry["verdict"], entry["problems"]), ("codex", "problem", [PROBLEM]))

    def test_a_problem_of_a_minor_kind_does_not_wake(self):
        self.launcher(report=verdict_report({"verdict": "problem", "problems": [{**PROBLEM, "kind": 7}]}))
        _, answer = self.review()
        self.assertIsNone(answer)

    def test_the_finished_job_folder_is_removed_and_a_finished_job_is_not_cancelled(self):
        self.review()
        self.assertEqual(self.commands(), ["start", "wait", "cleanup"])
        self.assertEqual(self.launcher_calls()[2]["argv"], ["cleanup", "job-1"])


class FallbackTests(CodexCase):
    def test_a_report_the_schema_rejects_goes_to_the_pair(self):
        good = {"verdict": "ok", "problems": []}
        wrong = {
            "no verdict line": "STATUS: done\nDone:\n- looks fine\n",
            "not json": "STATUS: done\nDone:\n- VERDICT_JSON: {oops}\n",
            "two verdict lines": verdict_report(good) + "- VERDICT_JSON: " + json.dumps(good) + "\n",
            "unsure": verdict_report({"verdict": "unsure", "problems": []}),
            "ok with problems": verdict_report({"verdict": "ok", "problems": [PROBLEM]}),
            "problem without problems": verdict_report({"verdict": "problem", "problems": []}),
            "extra key": verdict_report({**good, "note": "x"}),
            "missing field": verdict_report({"verdict": "problem", "problems": [{k: v for k, v in PROBLEM.items() if k != "fix"}]}),
            "kind is text": verdict_report({"verdict": "problem", "problems": [{**PROBLEM, "kind": "3"}]}),
            "kind is a boolean": verdict_report({"verdict": "problem", "problems": [{**PROBLEM, "kind": True}]}),
            "empty text": verdict_report({"verdict": "problem", "problems": [{**PROBLEM, "what": " "}]}),
        }
        for name, report in wrong.items():
            with self.subTest(name):
                self.ask_mock.reset_mock()
                self.launcher(report=report)
                _, answer = self.review()
                self.assertIsNone(answer)
                self.assert_pair_judged("malformed codex answer")

    def test_a_budget_refusal_goes_to_the_pair_and_names_the_reason(self):
        refusal = {"version": 1, "ok": False, "command": "start", "error": {"code": "budget_refused", "reason": "daily_cap", "message": "Codex usage today is 10 points"}}
        self.launcher(start=refusal, start_exit=3)
        self.review()
        self.assert_pair_judged("budget_refused (daily_cap)")
        self.assertEqual(self.commands(), ["start"])

    def test_a_usage_limit_goes_to_the_pair(self):
        self.launcher(status="limit", limit_reset="11:39 PM")
        self.review()
        self.assert_pair_judged("codex limit (resets 11:39 PM)")

    def test_a_job_the_launcher_stopped_at_its_run_limit_goes_to_the_pair(self):
        self.launcher(status="orphaned")
        self.review()
        self.assert_pair_judged("codex timeout")

    def test_a_job_that_ended_blocked_goes_to_the_pair(self):
        self.launcher(status="blocked", error="process exited with code 1")
        self.review()
        self.assert_pair_judged("codex ended as blocked: process exited with code 1")

    def test_a_wait_that_returns_while_the_job_still_runs_cancels_it(self):
        self.launcher(status="running", final=False)
        self.review()
        self.assert_pair_judged("codex timeout")
        self.assertEqual(self.commands(), ["start", "wait", "cancel", "cleanup"])

    def test_a_wait_that_outlives_its_process_timeout_cancels_the_job(self):
        self.wait_timeout = True
        self.review()
        self.assert_pair_judged("codex timeout")
        self.assertIn("cancel", self.commands())

    def test_a_launcher_that_prints_nothing_goes_to_the_pair(self):
        self.launcher(start={}, start_exit=1)
        self.review()
        self.assert_pair_judged("codex start refused")

    def test_a_missing_launcher_goes_to_the_pair(self):
        with mock.patch.object(REFLECT, "CODEX_RUN", self.dir / "no-such-codex-run.py"):
            self.review()
        self.assert_pair_judged("not found")

    def test_no_time_left_for_codex_goes_to_the_pair_without_starting_a_job(self):
        late = time.monotonic() - (REFLECT.DEADLINE - REFLECT.CALL_TIMEOUT - REFLECT.CODEX_MIN_SECONDS + 1)
        answer, error, _ = REFLECT.codex_review("text", str(self.project), "probe", late)
        self.assertEqual((answer, error), (None, "no time left for codex"))
        self.assertEqual(self.commands(), [])

    def test_the_run_limit_shrinks_so_the_first_model_of_the_pair_still_fits(self):
        spent = REFLECT.DEADLINE - REFLECT.CALL_TIMEOUT - REFLECT.CODEX_RUN_SECONDS + 20  # 20 s less than a full run is left
        REFLECT.TURNS_DIR.mkdir(parents=True)
        REFLECT.codex_review("text", str(self.project), "probe", time.monotonic() - spent)
        argv = self.launcher_calls()[0]["argv"]
        run_seconds = int(argv[argv.index("--run-seconds") + 1])
        self.assertLessEqual(run_seconds + spent + REFLECT.CALL_TIMEOUT, REFLECT.DEADLINE)
        self.assertLess(run_seconds, REFLECT.CODEX_RUN_SECONDS)
        self.assertGreaterEqual(run_seconds, REFLECT.CODEX_MIN_SECONDS)

    def test_a_fallback_review_still_decides_and_logs_why_codex_did_not(self):
        self.launcher(status="limit")
        self.ask_mock.return_value = ({"verdict": "problem", "problems": [PROBLEM]}, 0.02, "")
        what, answer = self.review()
        self.assertEqual(answer["problems"], [PROBLEM])
        self.assertIn("codex fell back", what)
        self.assertEqual(self.log_entry()["judge"], f"{REFLECT.FIRST_MODEL}+{REFLECT.SECOND_MODEL}")


class LauncherProcessTests(CodexCase):
    """One review through the launcher as a real child process (the other tests call the fake in process)."""

    def test_the_launcher_is_started_as_a_child_process_and_its_json_is_read(self):
        self.real_process = True
        self.launcher(report=verdict_report({"verdict": "problem", "problems": [PROBLEM]}))
        _, answer = self.review()
        self.assertEqual(answer["problems"], [PROBLEM])
        self.assertEqual(self.commands(), ["start", "wait", "cleanup"])


class TimeBudgetTests(unittest.TestCase):
    def test_the_codex_call_fits_the_hook_timeout_and_leaves_the_pair_its_first_call(self):
        hook = json.loads(FEATURE.read_text(encoding="utf-8"))["hooks"][0]
        self.assertGreater(hook["timeout"], REFLECT.DEADLINE)
        self.assertLessEqual(REFLECT.CODEX_RUN_SECONDS + REFLECT.CALL_TIMEOUT, REFLECT.DEADLINE)
        # the launcher call that waits is allowed run time plus its slack, and still ends before the hook's own deadline
        self.assertLess(REFLECT.CODEX_RUN_SECONDS + REFLECT.CODEX_KILL_SLACK + REFLECT.CODEX_CALL_TIMEOUT, hook["timeout"])

    def test_the_prompt_files_are_shipped_by_the_feature(self):
        files = json.loads(FEATURE.read_text(encoding="utf-8"))["files"]
        self.assertIn("hooks/reflect_codex_prompt.md", files)


if __name__ == "__main__":
    unittest.main()
