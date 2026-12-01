"""Run Python unittest modules one by one, recording and sweeping every process they start.

python -I -B base/tools/run-py-tests.py DIR [DIR ...] [--pattern test*.py] [-v]

Why: a test that starts a process and leaves it behind (or starts it without CREATE_NO_WINDOW on Windows) must not pile up
console hosts or orphans on the machine. This runner creates a ledger file, exports it as RIG_PROCESS_LEDGER (every
process-spawn.py start appends to it), runs each test module, sweeps the ledger after EACH module (kills what the module
left alive, by PID, with a pid-reuse check), and runs a guard thread that aborts the run when it opens console windows
or keeps too many recorded processes alive. At the end, also on abort or Ctrl+C, it sweeps everything and removes the
ledger.
"""

import argparse
import importlib.util
import os
import sys
import tempfile
import time
import unittest
from functools import partial
from pathlib import Path

spawn_spec = importlib.util.spec_from_file_location("process_spawn", Path(__file__).resolve().parent / "process-spawn.py")
process_spawn = importlib.util.module_from_spec(spawn_spec)
spawn_spec.loader.exec_module(process_spawn)

DEFAULT_PATTERN = "test*.py"


def test_files(directory, pattern):
    return sorted(Path(directory).glob(pattern))


def run_module(path, verbosity):
    """Load and run one test module with the standard text runner; return the unittest result."""
    loader = unittest.TestLoader()
    suite = loader.discover(str(path.parent), pattern=path.name, top_level_dir=str(path.parent))
    return unittest.TextTestRunner(verbosity=verbosity).run(suite)


def run_all(directories, pattern, verbosity, ledger_path, sweep=process_spawn.sweep, run_one=run_module):
    """Run every matching module of every directory; sweep the ledger after each; return the number of bad modules."""
    bad = 0
    for directory in directories:
        for path in test_files(directory, pattern):
            print("== %s" % path, flush=True)
            result = run_one(path, verbosity)
            if not result.wasSuccessful():
                bad += 1
            killed = sweep(ledger_path)
            if killed:
                print("process sweep after %s killed leftovers: %s" % (path.name, killed), file=sys.stderr, flush=True)
    return bad


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("directories", nargs="+")
    parser.add_argument("--pattern", default=DEFAULT_PATTERN)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)
    directories = [Path(d).resolve() for d in args.directories]
    missing = [str(d) for d in directories if not d.is_dir()]
    if missing:
        parser.error("not a directory: " + ", ".join(missing))

    descriptor, ledger_path = tempfile.mkstemp(prefix="rig-process-ledger-", suffix=".jsonl")
    os.close(descriptor)
    previous_ledger = os.environ.get(process_spawn.LEDGER_ENV)
    os.environ[process_spawn.LEDGER_ENV] = ledger_path
    started_at_ms = int(time.time() * 1000)
    guard = process_spawn.RunGuard(ledger_path, started_at_ms, partial(process_spawn.abort_run, ledger_path=ledger_path))
    guard.start()
    try:
        bad = run_all(directories, args.pattern, 2 if args.verbose else 1, ledger_path)
    finally:
        guard.stop()
        try:
            process_spawn.sweep(ledger_path)
        finally:
            if previous_ledger is None:
                os.environ.pop(process_spawn.LEDGER_ENV, None)
            else:
                os.environ[process_spawn.LEDGER_ENV] = previous_ledger
            try:
                os.remove(ledger_path)
            except OSError:
                pass
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
