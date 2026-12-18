import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "chief-delegation.py"


class ChiefDelegationTest(unittest.TestCase):
    def setUp(self):
        self.module = None
        if SCRIPT.is_file():
            spec = importlib.util.spec_from_file_location("chief_delegation", SCRIPT)
            self.module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.module)
        self.assertIsNotNone(self.module, "Codex chief engineer has no delegation profile or Claude executor")

    def profile(self, **features):
        with tempfile.TemporaryDirectory() as directory:
            rig_dir = Path(directory)
            (rig_dir / "state.json").write_text(json.dumps({"features": features}), encoding="utf-8")
            return self.module.profile(rig_dir)

    def test_installed_route_retains_codex_and_two_stage_cross_provider_review(self):
        text = self.profile(codex=True, volunteers=False)
        for value in ("codex-run.py", "prompt-path", "attach", "cancel", "luna", "terra", "sol",
                      "Sonnet", "haiku", "claude opus --effort high --read-only", "High severity",
                      "parallel", "STATUS", "blocked", "limit"):
            self.assertIn(value, text)
        self.assertNotIn("volunteer-run.py", text)
        self.assertIn("Native Codex subagents", text)

    def test_features_enable_their_own_launchers_only(self):
        text = self.profile(codex=False, volunteers=True)
        self.assertIn("volunteer-run.py", text)
        self.assertNotIn("codex-run.py", text)
        self.assertNotIn("terra", text)
        self.assertLess(text.index("volunteer-run.py"), text.index("claude haiku"))

    def test_missing_or_malformed_state_cannot_silently_change_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            rig_dir = Path(directory)
            with self.assertRaises(FileNotFoundError):
                self.module.profile(rig_dir)
            (rig_dir / "state.json").write_text('{"features":{"codex":"false"}}', encoding="utf-8")
            with self.assertRaises(ValueError):
                self.module.profile(rig_dir)

    def test_claude_read_only_uses_a_restricted_tool_list_and_never_prompts(self):
        argv = self.module.claude_args("claude.exe", "opus", "high", read_only=True)
        self.assertIn("--restricted", argv)
        self.assertIn("--safe-mode", argv)
        self.assertIn("--strict-mcp-config", argv)
        self.assertEqual(argv[argv.index("--permission-prompts") + 1], "none")
        self.assertEqual(argv[argv.index("--tools") + 1], "Read,Glob,Grep")
        self.assertNotIn("--dangerously-skip-permissions", argv)

    def test_claude_write_respects_owner_permissions_and_requires_model_effort(self):
        argv = self.module.claude_args("claude.exe", "haiku", "high", read_only=False)
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "acceptEdits")
        self.assertEqual(argv[argv.index("--setting-sources") + 1], "user")
        self.assertEqual(argv[argv.index("--model") + 1], "haiku")
        self.assertEqual(argv[argv.index("--effort") + 1], "high")
        self.assertIn("Bash(git commit:*)", argv)
        self.assertIn("Bash(git push:*)", argv)
        self.assertNotIn("--allowedTools", argv)
        self.assertNotIn("--dangerously-skip-permissions", argv)
        with self.assertRaises(ValueError):
            self.module.claude_args("claude.exe", "fable", "high", read_only=True)
        with self.assertRaises(ValueError):
            self.module.claude_args("claude.exe", "haiku", "ultra", read_only=False)
        with self.assertRaises(ValueError):
            self.module.claude_args("claude.exe", "opus", "high", read_only=False)

    def test_explicit_approval_enables_fable_without_broadening_tools(self):
        argv = self.module.claude_args("claude.exe", "fable", "high", read_only=True, approved=True)
        self.assertEqual(argv[argv.index("--model") + 1], "fable")
        self.assertEqual(argv[argv.index("--tools") + 1], "Read,Glob,Grep")

    def test_executor_sends_utf8_brief_over_stdin_and_returns_validated_report(self):
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory)
            prompt = cwd / "brief.txt"
            prompt.write_text("\u041d\u0430\u0439\u0434\u0438 \u043e\u0431\u044a\u044f\u0432\u043b\u0435\u043d\u0438\u0435 \u0444\u0443\u043d\u043a\u0446\u0438\u0438.", encoding="utf-8")
            fake = cwd / "fake_cli.py"
            fake.write_text(
                "import json, sys\n"
                "task = sys.stdin.buffer.read().decode('utf-8')\n"
                "assert task.startswith('\u041d\u0430\u0439\u0434\u0438 \u043e\u0431\u044a\u044f\u0432\u043b\u0435\u043d\u0438\u0435 \u0444\u0443\u043d\u043a\u0446\u0438\u0438.')\n"
                "assert 'STATUS: done | question | blocked' in task\n"
                "assert 'Do not delegate, commit or push' in task\n"
                "print(json.dumps({'is_error': False, 'result': 'STATUS: done\\nDone: \u041d\u0430\u0439\u0434\u0435\u043d\u043e'}))\n",
                encoding="utf-8",
            )
            args = SimpleNamespace(cwd=cwd, model="sonnet", effort="medium", read_only=True,
                                   approved=False, prompt_file=prompt)
            output = io.StringIO()
            with patch.object(self.module.shutil, "which", return_value=sys.executable), \
                    patch.object(self.module, "claude_args", return_value=[sys.executable, "-I", str(fake)]), \
                    contextlib.redirect_stdout(output):
                self.module.run_claude(args)
            self.assertEqual(output.getvalue(), "STATUS: done\nDone: \u041d\u0430\u0439\u0434\u0435\u043d\u043e\n")
