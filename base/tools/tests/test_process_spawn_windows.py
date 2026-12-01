"""Windows behaviour: a console-less launcher starting a console program through the helper opens no visible console window.

The defect: a process started without CREATE_NO_WINDOW by a parent that has no console (DETACHED_PROCESS) gets a NEW
visible console, backed by a conhost.exe/OpenConsole.exe child of that parent. The test starts a launcher with
DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP through the helper; the launcher starts `cmd /c ping` through the helper too
and the test watches the whole tree with Toolhelp snapshots every ~30 ms for a visible window owned by a console host
that belongs to the tree.

RIG_TEST_WINDOW_CONTROL=1 runs the same launcher with a bare subprocess.Popen instead and expects the window, which
proves the watcher can see one; it flashes a console window for about two seconds, so it is off in ordinary runs.
"""
import importlib.util
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

SPAWN = Path(__file__).resolve().parents[1] / "process-spawn.py"
SPEC = importlib.util.spec_from_file_location("process_spawn", SPAWN)
ps = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ps)

# Polling period of the tree watcher: short enough to catch a console window that lives for the whole 2 s ping.
SNAPSHOT_SECONDS = 0.03
# Bound for the launched tree to end (ping -n 2 takes about 1 s plus start-up).
TREE_TIMEOUT_SECONDS = 60
CONSOLE_HOSTS = {"conhost.exe", "openconsole.exe"}
CONSOLE_WINDOW_CLASSES = {"PseudoConsoleWindow", "ConsoleWindowClass"}
LAUNCHER = """
import importlib.util, subprocess, sys
spec = importlib.util.spec_from_file_location("process_spawn", sys.argv[1])
ps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ps)
args = ["cmd", "/c", "ping", "-n", "2", "127.0.0.1"]
quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
child = subprocess.Popen(args, **quiet) if sys.argv[2] == "bare" else ps.popen(args, **quiet)
child.wait()
"""

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    TH32CS_SNAPPROCESS = 0x00000002
    MAX_PATH = 260

    class ProcessEntry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", ctypes.c_wchar * MAX_PATH)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]

    def snapshot():
        """Return {pid: (ppid, lowercase exe name)} of all processes."""
        handle = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        table = {}
        try:
            entry = ProcessEntry()
            entry.dwSize = ctypes.sizeof(ProcessEntry)
            more = kernel32.Process32FirstW(handle, ctypes.byref(entry))
            while more:
                table[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile.lower())
                more = kernel32.Process32NextW(handle, ctypes.byref(entry))
        finally:
            kernel32.CloseHandle(handle)
        return table

    def visible_windows():
        """Return [(owner pid, class name)] of every visible top-level window."""
        found = []

        def visit(hwnd, _):
            if user32.IsWindowVisible(hwnd):
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                name = ctypes.create_unicode_buffer(256)
                user32.GetClassNameW(hwnd, name, len(name))
                found.append((pid.value, name.value))
            return True

        user32.EnumWindows(WNDENUMPROC(visit), 0)
        return found


@unittest.skipUnless(os.name == "nt", "Windows console hosts")
class NoVisibleConsoleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.script = Path(self.temp.name) / "launcher.py"
        self.script.write_text(LAUNCHER, encoding="utf-8")
        self.procs = []
        self.addCleanup(self.kill_started)

    def kill_started(self):
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()  # TerminateProcess on this PID only
            proc.wait()

    def watch(self, mode):
        """Start the launcher console-less and return the (owner pid, class) of visible windows of console hosts in its tree."""
        launcher = ps.popen([sys.executable, "-I", str(self.script), str(SPAWN), mode],
                            creationflags=ps.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.procs.append(launcher)
        tree, seen = {launcher.pid}, []
        deadline = time.monotonic() + TREE_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            table = snapshot()
            grew = True
            while grew:  # a process joins the tree when its parent is in it; names are kept for the console hosts
                grew = False
                for pid, (ppid, _) in table.items():
                    if ppid in tree and pid not in tree:
                        tree.add(pid)
                        grew = True
            hosts = {pid for pid in tree if table.get(pid, (0, ""))[1] in CONSOLE_HOSTS}
            for owner, name in visible_windows():
                # Measured: a visible console of a console-less parent shows up as a PseudoConsoleWindow owned by the
                # console program (cmd.exe) in the tree, plus a terminal-app window outside the tree (not counted: a
                # terminal the owner opens during the run must not fail the test).
                if owner in hosts or (owner in tree and name in CONSOLE_WINDOW_CLASSES):
                    seen.append((owner, name))
            if launcher.poll() is not None and not any(pid in table for pid in tree if pid != launcher.pid):
                break
            time.sleep(SNAPSHOT_SECONDS)
        else:
            self.fail("the launched tree did not end")
        return seen

    def test_a_console_less_launcher_through_the_helper_opens_no_visible_console(self):
        self.assertEqual(self.watch("hidden"), [])

    @unittest.skipUnless(os.environ.get("RIG_TEST_WINDOW_CONTROL") == "1", "flashes a console window; opt-in control")
    def test_control_a_bare_popen_from_a_console_less_launcher_does_open_one(self):
        self.assertTrue(self.watch("bare"))


if __name__ == "__main__":
    unittest.main()
