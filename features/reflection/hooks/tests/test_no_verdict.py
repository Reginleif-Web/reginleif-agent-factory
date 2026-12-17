"""Tests for the one-time notice when every judge path of the Stop hook ended with no verdict.

No model is called: `ask` is faked and the Codex launcher is the fake of test_codex_judge.
"""
import json
import unittest
from io import BytesIO, TextIOWrapper
from unittest import mock

from test_codex_judge import CodexCase, REFLECT

DEAD = (None, 0.0, "judge died")
NOTICE = "ended without a verdict"


class NoVerdictNoticeTests(CodexCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(REFLECT, "WAKE_DIR", self.dir / "wake")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.stop_payload = self.payload("Run the tests and report.", "The tests pass.")

    def hook(self, payload=None):
        """Run main() as the Stop hook; returns (exit code or None, stderr text)."""
        encoded = json.dumps(payload or self.stop_payload).encode("utf-8")
        err = TextIOWrapper(BytesIO(), encoding="utf-8")
        code = None
        with TextIOWrapper(BytesIO(encoded)) as stdin, mock.patch("sys.stdin", stdin), \
                mock.patch("sys.stderr", err), mock.patch("sys.argv", ["reflect.py"]):
            try:
                REFLECT.main()
            except SystemExit as stop:
                code = stop.code
        err.flush()
        return code, err.buffer.getvalue().decode("utf-8")

    def assert_notice(self, result):
        code, text = result
        self.assertEqual(code, REFLECT.WAKE_EXIT)
        self.assertIn(REFLECT.WAKE_MARKER, text)
        self.assertIn(NOTICE, text)

    def test_a_dead_pair_gives_the_owner_one_notice(self):
        self.write_projects({})
        self.ask_mock.return_value = DEAD
        self.assert_notice(self.hook())

    def test_codex_and_the_pair_both_dead_give_the_notice_after_the_fallback(self):
        self.launcher(report="STATUS: done\nDone:\n- looks fine\n")  # Codex gives no verdict line
        self.ask_mock.return_value = DEAD
        self.assert_notice(self.hook())
        self.ask_mock.assert_called()

    def test_codex_dead_but_the_pair_decides_gives_no_notice(self):
        self.launcher(report="STATUS: done\nDone:\n- looks fine\n")
        self.assertEqual(self.hook(), (None, ""))

    def test_a_crashed_judge_gives_the_notice(self):
        self.write_projects({})
        self.ask_mock.side_effect = RuntimeError("boom")
        self.assert_notice(self.hook())

    def test_a_verdict_gives_no_notice(self):
        self.assertEqual(self.hook(), (None, ""))

    def test_a_deliberate_stop_and_a_trivial_turn_give_no_notice(self):
        self.write_projects({})
        self.ask_mock.return_value = DEAD
        self.assertEqual(self.hook({**self.stop_payload, "stop_hook_active": True}), (None, ""))
        trivial = {**self.stop_payload, "transcript_path": str(self.dir / "missing.jsonl")}
        self.assertEqual(self.hook(trivial), (None, ""))

    def test_the_same_turn_is_told_once_and_the_notice_turn_is_not_reviewed(self):
        self.write_projects({})
        self.ask_mock.return_value = DEAD
        self.assert_notice(self.hook())
        calls = self.ask_mock.call_count
        self.assertEqual(self.hook(), (None, ""))  # the turn that delivers the notice: guarded, no review
        self.assertEqual(self.ask_mock.call_count, calls)
        self.assertEqual(self.hook(), (None, ""))  # the same turn again: no second notice
        self.assertEqual(self.ask_mock.call_count, calls + 1)

    def test_a_later_turn_with_no_verdict_is_told_again(self):
        self.write_projects({})
        self.ask_mock.return_value = DEAD
        self.assert_notice(self.hook())
        self.assertEqual(self.hook(), (None, ""))
        other = self.payload("Run it again.", "The second run also passes after the change.")
        self.assert_notice(self.hook(other))


if __name__ == "__main__":
    unittest.main()
