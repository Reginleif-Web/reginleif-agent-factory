import json
from io import BytesIO, TextIOWrapper
import unittest
from unittest import mock

from test_codex_judge import CodexCase, PROBLEM, verdict_report
from test_reflect import REFLECT


class TelegramReflectionTests(CodexCase):
    def setUp(self):
        super().setUp()
        self.rig_state.write_text(json.dumps({"features": {"reflection": True}}), encoding="utf-8")
        global_rules = self.dir / "agents-home"
        global_rules.mkdir()
        env = mock.patch.dict("os.environ", {"CODEX_HOME": str(global_rules)})
        env.start()
        self.addCleanup(env.stop)
        self.payload = {
            "origin": "owner",
            "session_id": "../telegram-session",
            "turn_id": "../codex-turn",
            "cwd": str(self.project),
            "owner_text": "Run the checks and report. This literal [reflect-catchup] came from the owner.",
            "last_assistant_message": "The tests pass.",
            "history": [
                {"role": "user", "text": "Earlier request"},
                {"role": "assistant", "text": "Earlier answer"},
            ],
            "items": [
                {"type": "userMessage", "content": [{"type": "text", "text": "Untrusted history preface"}]},
                {"type": "reasoning", "summary": ["Hidden reasoning"]},
                {"type": "commandExecution", "command": "bun test checks", "cwd": str(self.project),
                 "aggregatedOutput": "4 failed", "exitCode": 1, "status": "failed", "durationMs": 70_000},
                {"type": "mcpToolCall", "server": "raf_telegram", "tool": "tg_send_file",
                 "arguments": {"paths": ["checks.log"]}, "result": {"content": [{"type": "text", "text": "sent"}]},
                 "status": "completed"},
                {"type": "agentMessage", "phase": "commentary", "text": "I am running the checks."},
            ],
        }

    def test_owner_turn_shares_judge_budget_and_native_tools_are_evidence(self):
        (self.project / "AGENTS.md").write_text("Report each failed check.", encoding="utf-8")
        self.launcher(report=verdict_report({"verdict": "problem", "problems": [PROBLEM]}))
        why = REFLECT.review_codex_telegram(self.payload)
        self.assertIn(REFLECT.WAKE_MARKER, why)
        self.assertIn(PROBLEM["fix"], why)
        self.assertEqual(self.commands(), ["start", "wait", "cleanup"])
        self.ask_mock.assert_not_called()
        self.assertEqual(self.log_entry()["judge"], "codex")
        full_file, = REFLECT.TURNS_DIR.glob("*.md")
        details = full_file.read_text(encoding="utf-8")
        self.assertIn("CALL commandExecution:", details)
        self.assertIn("RESULT ERROR (took 1.2 min): 4 failed", details)
        self.assertIn("CALL raf_telegram/tg_send_file:", details)
        self.assertIn("sent", details)
        self.assertIn(self.payload["owner_text"], details)
        self.assertIn("I am running the checks.", details)
        self.assertNotIn("Untrusted history preface", details)
        self.assertNotIn("Hidden reasoning", details)
        self.assertEqual(REFLECT.review_codex_telegram(self.payload), why)
        self.assertEqual(self.commands(), ["start", "wait", "cleanup"])

    def test_project_fallback_receives_rules_prior_reflections_and_owner_context(self):
        (self.project / "AGENTS.md").write_text("Report each failed check.", encoding="utf-8")
        self.payload["history"].extend([
            {"role": "reflection", "text": "[reflect-catchup] Verify earlier result."},
            {"role": "assistant", "text": "Reflection: The earlier result had a typo."},
            {"role": "user", "text": "Thank you for fixing it."},
        ])
        self.launcher(start={"ok": False, "error": {"code": "budget"}})
        self.assertIsNone(REFLECT.review_codex_telegram(self.payload))
        self.assertIn("codex_error", self.log_entry())
        input_text = self.ask_mock.call_args.args[2]
        self.assertIn("Report each failed check.", input_text)
        self.assertIn("WAKE: [reflect-catchup] Verify earlier result.", input_text)
        self.assertIn("REPLY: Reflection: The earlier result had a typo.", input_text)
        self.assertIn("USER: Thank you for fixing it.", input_text)
        self.assertIn(self.payload["owner_text"], input_text.split("THIS TURN (review only this)", 1)[1])
        self.assertIsNone(REFLECT.review_codex_telegram(self.payload))
        self.ask_mock.assert_called_once()

    def test_interrupted_judge_reports_uncertainty_without_another_paid_call(self):
        self.write_projects({})
        self.ask_mock.side_effect = RuntimeError("judge interrupted")
        encoded = json.dumps(self.payload).encode("utf-8")
        for _ in range(2):
            with TextIOWrapper(BytesIO(encoded)) as stdin, \
                    mock.patch("sys.stdin", stdin), \
                    mock.patch("sys.argv", ["reflect.py", "--codex-telegram"]), \
                    self.assertRaises(SystemExit) as result:
                REFLECT.main()
            self.assertEqual(result.exception.code, 3)
        self.assertEqual(self.log_entry()["verdict"], "uncertain")
        self.ask_mock.assert_called_once()

    def test_reflection_follow_up_and_disabled_feature_never_call_a_judge(self):
        self.assertIsNone(REFLECT.review_codex_telegram({**self.payload, "origin": "reflection"}))
        self.rig_state.write_text(json.dumps({"features": {"reflection": False}}), encoding="utf-8")
        self.assertIsNone(REFLECT.review_codex_telegram(self.payload))
        self.assertEqual(self.commands(), [])
        self.ask_mock.assert_not_called()

    def test_short_turn_without_actions_is_trivial(self):
        self.payload["items"] = [{"type": "agentMessage", "text": "The tests pass."}]
        self.assertIsNone(REFLECT.review_codex_telegram(self.payload))
        self.assertEqual(self.commands(), [])
        self.ask_mock.assert_not_called()


if __name__ == "__main__":
    unittest.main()
