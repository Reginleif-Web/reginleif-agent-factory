"""Every Python site that starts a process goes through process-spawn.py (hidden window on Windows, recorded in the ledger).

The scan walks every .py file under base/, features/ and factory/ with ast and fails on a call or reference to
subprocess.Popen/run/call/check_call/check_output/getoutput/getstatusoutput, os.system/popen/spawn*/startfile or
asyncio.create_subprocess_* that is neither the helper itself nor carries an explicit hide flag or a justified pragma.
Strings holding scripts for child processes are not parsed; those scripts load the helper too (their tests check it).
"""
import ast
import os
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCANNED = ("base", "features", "factory")
HELPER = ROOT / "base" / "tools" / "process-spawn.py"
SKIPPED_DIRS = {"node_modules", "__pycache__", ".venv", ".tmp"}
SUBPROCESS_STARTERS = {"Popen", "run", "call", "check_call", "check_output", "getoutput", "getstatusoutput"}
OS_STARTERS = {"system", "popen", "startfile", "spawnl", "spawnle", "spawnlp", "spawnlpe", "spawnv", "spawnve",
               "spawnvp", "spawnvpe"}
ASYNCIO_STARTERS = {"create_subprocess_exec", "create_subprocess_shell"}
# A standalone script that cannot import the helper may pass the hide flag itself: creationflags that names this.
HIDE_FLAG = "CREATE_NO_WINDOW"
# A line that must stay a bare reference (a test wrapping the real Popen) says why: `# process-spawn-ok: <reason>`.
PRAGMA = re.compile(r"#\s*process-spawn-ok:\s*(\S.*)")


def starter_kind(node, aliases):
    """Return the dotted name when this attribute node names a process starter, else None."""
    if not (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)):
        return None
    module = aliases.get(node.value.id)
    starters = {"subprocess": SUBPROCESS_STARTERS, "os": OS_STARTERS, "asyncio": ASYNCIO_STARTERS}.get(module, ())
    if node.attr in starters or (module == "os" and node.attr.startswith("spawn")):
        return "%s.%s" % (module, node.attr)
    return None


def hides_window(call):
    return any(keyword.arg == "creationflags" and HIDE_FLAG in ast.unparse(keyword.value) for keyword in call.keywords)


def find_violations(source, name="<source>"):
    """Return [(line, text)] for every starter in `source` that is neither hidden nor justified."""
    tree = ast.parse(source, filename=name)
    lines = source.splitlines()
    aliases = {}
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in ("subprocess", "os", "asyncio"):
                    aliases[alias.asname or alias.name] = alias.name
    hidden_calls = {id(call.func) for call in ast.walk(tree) if isinstance(call, ast.Call) and hides_window(call)}
    for node in ast.walk(tree):
        text = None
        if isinstance(node, ast.ImportFrom) and node.module in ("subprocess", "os", "asyncio"):
            starters = {"subprocess": SUBPROCESS_STARTERS, "os": OS_STARTERS, "asyncio": ASYNCIO_STARTERS}[node.module]
            names = [alias.name for alias in node.names if alias.name in starters or alias.name.startswith("spawn")]
            if names:
                text = "from %s import %s" % (node.module, ", ".join(names))
        elif isinstance(node, ast.Attribute) and id(node) not in hidden_calls:
            text = starter_kind(node, aliases)
        if text is None:
            continue
        pragma = PRAGMA.search(lines[node.lineno - 1])
        if not pragma:
            found.append((node.lineno, text))
    return sorted(found)


def scanned_files():
    for top in SCANNED:
        for path in sorted((ROOT / top).rglob("*.py")):
            if SKIPPED_DIRS.isdisjoint(path.relative_to(ROOT).parts) and path != HELPER:
                yield path


class FinderTests(unittest.TestCase):
    """The scan itself: it must see a bare start however it is written, and accept only the allowed forms."""

    def test_bare_starters_are_found(self):
        source = "\n".join([
            "import subprocess, os",
            "import subprocess as sp",
            "subprocess.run(['a'])",
            "sp.Popen(['a'])",
            "subprocess.check_output(['a'])",
            "os.system('a')",
            "os.spawnv(os.P_WAIT, 'a', ['a'])",
            "def f(run=subprocess.run): pass",
            "from subprocess import Popen",
        ])
        self.assertEqual([line for line, _ in find_violations(source)], [3, 4, 5, 6, 7, 8, 9])

    def test_other_subprocess_names_and_strings_are_not_starters(self):
        source = "\n".join([
            "import subprocess",
            "subprocess.TimeoutExpired, subprocess.PIPE, subprocess.CompletedProcess, subprocess.list2cmdline",
            "x = 'subprocess.run(a)'",
            "process_spawn.run(['a'])",
        ])
        self.assertEqual(find_violations(source), [])

    def test_an_explicit_hide_flag_or_a_reasoned_pragma_is_accepted(self):
        source = "\n".join([
            "import subprocess",
            "subprocess.run(['a'], creationflags=CREATE_NO_WINDOW)",
            "subprocess.Popen(['a'], creationflags=base | vr.CREATE_NO_WINDOW if nt else 0)",
            "subprocess.run(['a'], creationflags=0)",
            "r = subprocess.Popen  # process-spawn-ok: wraps the real Popen",
            "r = subprocess.Popen  # process-spawn-ok:",
        ])
        self.assertEqual([line for line, _ in find_violations(source)], [4, 6])


class ScanTests(unittest.TestCase):
    def test_there_are_files_to_scan(self):
        names = {path.name for path in scanned_files()}
        self.assertTrue({"process-job.py", "codex-run.py", "volunteer-run.py", "reflect.py", "session_record.py"} <= names)

    def test_no_python_file_starts_a_process_outside_the_helper(self):
        problems = []
        for path in scanned_files():
            for line, text in find_violations(path.read_text(encoding="utf-8"), str(path)):
                problems.append("%s:%d  %s" % (path.relative_to(ROOT).as_posix(), line, text))
        self.assertEqual(problems, [], "start processes through base/tools/process-spawn.py (popen/run/check_output), "
                                       "which adds CREATE_NO_WINDOW and records the process:\n" + "\n".join(problems))

    def test_the_helper_itself_hides_every_start(self):
        # The helper is exempt from the scan above; its own starts must all go through _start/_hidden.
        starts = [node for node in ast.walk(ast.parse(HELPER.read_text(encoding="utf-8")))
                  if isinstance(node, ast.Attribute) and node.attr == "Popen"]
        self.assertEqual(len(starts), 1)


if __name__ == "__main__":
    unittest.main()
