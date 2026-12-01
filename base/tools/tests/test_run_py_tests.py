"""The runner sweeps the ledger after each test module and at the end, and removes the ledger."""
import contextlib
import importlib.util
import io
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[1] / "run-py-tests.py"
SPEC = importlib.util.spec_from_file_location("run_py_tests", RUNNER)
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
ps = runner.process_spawn
# How long the leaking test's child would live if nothing killed it.
LEAK_SECONDS = 120
# Bound for the killed child to disappear from the process table.
GONE_SECONDS = 15

LEAKING_MODULE = """
import importlib.util, subprocess, sys, unittest
spec = importlib.util.spec_from_file_location("process_spawn", %r)
ps = importlib.util.module_from_spec(spec); spec.loader.exec_module(ps)


class Leak(unittest.TestCase):
    def test_leaves_a_child_behind(self):
        child = ps.popen([sys.executable, "-I", "-c", "import time; time.sleep(%d)"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        open(%r, "w").write(str(child.pid))
"""


class Result:
    def __init__(self, ok):
        self.ok = ok

    def wasSuccessful(self):
        return self.ok


class RunAllTests(unittest.TestCase):
    def test_the_ledger_is_swept_after_each_module_in_order_and_failures_are_counted(self):
        with tempfile.TemporaryDirectory() as directory:
            for name in ("test_a.py", "test_b.py", "helper.py"):
                (Path(directory) / name).write_text("", encoding="utf-8")
            events = []
            outcomes = {"test_a.py": True, "test_b.py": False}

            def run_one(path, verbosity):
                events.append(("run", path.name))
                return Result(outcomes[path.name])

            def sweep(ledger):
                events.append(("sweep", ledger))
                return []

            with contextlib.redirect_stdout(io.StringIO()):
                bad = runner.run_all([Path(directory)], "test*.py", 1, "LEDGER", sweep=sweep, run_one=run_one)
        self.assertEqual(bad, 1)
        self.assertEqual(events, [("run", "test_a.py"), ("sweep", "LEDGER"), ("run", "test_b.py"), ("sweep", "LEDGER")])


class MainTests(unittest.TestCase):
    def test_a_process_a_module_leaves_behind_is_killed_and_the_ledger_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            pid_file = Path(directory) / "pid.txt"
            (Path(directory) / "test_leak.py").write_text(
                LEAKING_MODULE % (str(runner.Path(runner.__file__).parent / "process-spawn.py"), LEAK_SECONDS, str(pid_file)),
                encoding="utf-8")
            before = os.environ.get(ps.LEDGER_ENV)
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                code = runner.main([directory])
            self.assertEqual(code, 0)
            self.assertEqual(os.environ.get(ps.LEDGER_ENV), before)
            pid = int(pid_file.read_text())
            deadline = time.monotonic() + GONE_SECONDS
            while pid in {row.pid for row in ps.read_process_table()} and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertNotIn(pid, {row.pid for row in ps.read_process_table()}, "the leaked child survived the sweep")
            # The module name is unique per run, so unload it for a clean sys.modules.
            sys.modules.pop("test_leak", None)

    def test_a_failing_module_gives_a_nonzero_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "test_bad.py").write_text(
                "import unittest\n\n\nclass Bad(unittest.TestCase):\n    def test_fails(self):\n        self.fail('x')\n",
                encoding="utf-8")
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(runner.main([directory]), 1)
            sys.modules.pop("test_bad", None)


if __name__ == "__main__":
    unittest.main()
