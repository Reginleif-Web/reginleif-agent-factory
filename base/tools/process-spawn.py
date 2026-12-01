"""Start child processes hidden and recorded, and sweep or guard against leaked ones; loaded by path.

Why: on Windows a process started without CREATE_NO_WINDOW by a parent that has no console (for example a
DETACHED_PROCESS one) gets a NEW visible console, which the default-terminal delegation backs with an OpenConsole.exe
process that can outlive the run. So every Python site that starts a process goes through popen/run/check_output here:
they always add CREATE_NO_WINDOW on Windows and, when RIG_PROCESS_LEDGER names a file, append one JSON line per started
process so a runner can find and kill what a run left behind (sweep) and stop a run that leaks (RunGuard).

Callers load this file by path (importlib.util.spec_from_file_location), the same way process-job.py is loaded.
"""

import collections
import json
import os
import subprocess
import sys
import threading
import time
import zlib

# Microsoft CreateProcess creation flags and STARTUPINFO constants.
CREATE_NO_WINDOW = 0x08000000
DETACHED_PROCESS = 0x00000008
STARTF_USESHOWWINDOW = 0x00000001
SW_HIDE = 0

LEDGER_ENV = "RIG_PROCESS_LEDGER"

# Clock tolerance between the ledger's startedAtMs (taken in the starter right after the start returned) and the
# creation time Windows reports: a live process created later than startedAtMs + this is a different process that
# reused the pid, never ours.
CREATED_AFTER_START_TOLERANCE_MS = 2000
# A started process cannot have been created more than this before the starter noted it: Popen returns within
# milliseconds of CreateProcess; a minute is a wide margin that still rejects a pid reused from an old process.
CREATED_BEFORE_START_LIMIT_MS = 60000

# Limit for one process-table read: one hidden powershell call; a Windows box with a few thousand processes answers in
# about a second, so this only guards against a hung WMI service.
TABLE_TIMEOUT_SECONDS = 30
# How often the guard reads the table: often enough to stop a leak within seconds, rare enough that the ~1 s of
# powershell work per read stays a small part of a test run.
GUARD_INTERVAL_SECONDS = 5
# Zero new console-host windows are legitimate during a suite; 3 is margin for terminals the owner opens during a run.
MAX_NEW_CONSOLE_WINDOWS = 3
# Peak of live ledger-recorded processes plus their descendants (hidden console hosts included) that any single Python
# test file reaches: 6, sampled every ~10 ms (Toolhelp snapshots + the ledger) while each file ran alone on Windows,
# stable over repeated runs: test_volunteer_run.py 6 (92 tests), test_codex_run_factory.py 6 (35 tests),
# test_process_job.py 4-5, test_codex_run.py 3, every other file at most 3. The Python suites run serially in one runner
# and the runner sweeps the ledger after every module, so this is the whole concurrency of a run. The bound is the
# measured peak x 2, rounded up.
MEASURED_PEAK_LIVE_STARTED = 6
MAX_LIVE_STARTED = 12
# Exit status of a run stopped by the guard; distinct from a test failure (1).
GUARD_EXIT_CODE = 3

ProcessRow = collections.namedtuple("ProcessRow", "pid ppid created_ms name command")

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    PROCESS_TERMINATE = 0x0001
    SYNCHRONIZE = 0x00100000
    WAIT_OBJECT_0 = 0
    WAIT_ABANDONED = 0x80
    MUTEX_WAIT_MILLISECONDS = 5000

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _kernel32.TerminateProcess.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.CloseHandle.restype = wintypes.BOOL
    _kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    _kernel32.CreateMutexW.restype = wintypes.HANDLE
    _kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    _kernel32.WaitForSingleObject.restype = wintypes.DWORD
    _kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    _kernel32.ReleaseMutex.restype = wintypes.BOOL


def _hidden(kwargs):
    """Return Popen keyword arguments that start the process without a visible console window (Windows only)."""
    if os.name != "nt":
        return kwargs
    kwargs = dict(kwargs)
    flags = kwargs.get("creationflags", 0) | CREATE_NO_WINDOW
    kwargs["creationflags"] = flags
    if flags & DETACHED_PROCESS:
        # CREATE_NO_WINDOW is ignored together with DETACHED_PROCESS; SW_HIDE keeps a GUI-capable child hidden too.
        startup = kwargs.get("startupinfo") or subprocess.STARTUPINFO()
        startup.dwFlags |= STARTF_USESHOWWINDOW
        startup.wShowWindow = SW_HIDE
        kwargs["startupinfo"] = startup
    return kwargs


def _with_ledger_env(kwargs):
    """An explicit env without the ledger variable would cut the chain of recorded descendants; add it."""
    path = os.environ.get(LEDGER_ENV)
    env = kwargs.get("env")
    if path and env is not None and LEDGER_ENV not in env:
        kwargs = dict(kwargs)
        kwargs["env"] = dict(env, **{LEDGER_ENV: path})
    return kwargs


def _command_text(cmd):
    if isinstance(cmd, (list, tuple)):
        return subprocess.list2cmdline([os.fsdecode(part) for part in cmd])
    return os.fsdecode(cmd)


def _append_locked(path, data):
    """Append bytes to the ledger; on Windows under a named mutex, because concurrent appends are not atomic there."""
    mutex = None
    if os.name == "nt":
        # crc32, not hash(): str hashes differ per process and every process must derive the same mutex name.
        name = "Local\\rig-process-ledger-%08x" % zlib.crc32(os.path.abspath(path).lower().encode("utf-8", "replace"))
        mutex = _kernel32.CreateMutexW(None, False, name)
        if mutex:
            _kernel32.WaitForSingleObject(mutex, MUTEX_WAIT_MILLISECONDS)
    try:
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_BINARY", 0)
        descriptor = os.open(path, flags, 0o600)
        try:
            os.write(descriptor, data)
        finally:
            os.close(descriptor)
    finally:
        if mutex:
            _kernel32.ReleaseMutex(mutex)
            _kernel32.CloseHandle(mutex)


def record(pid, cmd):
    """Append one ledger line for a started process when RIG_PROCESS_LEDGER names a file; never raises."""
    path = os.environ.get(LEDGER_ENV)
    if not path:
        return
    entry = {"pid": pid, "startedAtMs": int(time.time() * 1000), "owner": os.getpid(), "command": _command_text(cmd)}
    try:
        _append_locked(path, (json.dumps(entry, ensure_ascii=True) + "\n").encode("ascii"))
    except OSError:
        pass


def _start(cmd, recorded, kwargs):
    proc = subprocess.Popen(cmd, **_hidden(_with_ledger_env(kwargs)))
    if recorded:
        record(proc.pid, cmd)
    return proc


def popen(cmd, **kwargs):
    """subprocess.Popen that never opens a console window on Windows and is recorded in the ledger."""
    return _start(cmd, True, kwargs)


def _run(cmd, recorded, input=None, capture_output=False, timeout=None, check=False, **kwargs):
    """subprocess.run on top of _start, with the same timeout, check and capture behaviour."""
    if input is not None:
        if kwargs.get("stdin") is not None:
            raise ValueError("stdin and input arguments may not both be used.")
        kwargs["stdin"] = subprocess.PIPE
    if capture_output:
        if kwargs.get("stdout") is not None or kwargs.get("stderr") is not None:
            raise ValueError("stdout and stderr arguments may not be used with capture_output.")
        kwargs["stdout"] = subprocess.PIPE
        kwargs["stderr"] = subprocess.PIPE
    with _start(cmd, recorded, kwargs) as process:
        try:
            stdout, stderr = process.communicate(input, timeout=timeout)
        except subprocess.TimeoutExpired as expired:
            process.kill()
            if os.name == "nt":
                expired.stdout, expired.stderr = process.communicate()
            else:
                process.wait()
            raise
        except BaseException:
            process.kill()
            raise
        code = process.poll()
        if check and code:
            raise subprocess.CalledProcessError(code, process.args, output=stdout, stderr=stderr)
    return subprocess.CompletedProcess(process.args, code, stdout, stderr)


def run(cmd, **kwargs):
    """subprocess.run that never opens a console window on Windows and is recorded in the ledger."""
    return _run(cmd, True, **kwargs)


def check_output(cmd, **kwargs):
    """subprocess.check_output through run()."""
    kwargs.setdefault("stdin", subprocess.DEVNULL)
    return run(cmd, stdout=subprocess.PIPE, check=True, **kwargs).stdout


# ---------------------------------------------------------------------------------------------------------------------
# Process table


# One hidden powershell call prints a line per process: pid|ppid|createdMs|name|commandLine (CR/LF in a command line
# replaced by a space; a process without a creation time, such as System, prints 0).
WINDOWS_TABLE_SCRIPT = (
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
    "Get-CimInstance Win32_Process | ForEach-Object { "
    "$created = 0; if ($_.CreationDate) { $created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; "
    "'{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $_.ParentProcessId, $created, $_.Name, "
    "($_.CommandLine -replace '[\\r\\n]+', ' ') }")


def parse_table(text):
    """Parse `pid|ppid|createdMs|name|commandLine` lines into ProcessRow values; unreadable lines are skipped."""
    rows = []
    for line in text.splitlines():
        parts = line.split("|", 4)
        if len(parts) < 4:
            continue
        try:
            pid, ppid, created = int(parts[0]), int(parts[1]), int(parts[2])
        except ValueError:
            continue
        rows.append(ProcessRow(pid, ppid, created, parts[3], parts[4] if len(parts) > 4 else ""))
    return rows


def read_process_table():
    """Read the live process table: one hidden powershell call on Windows, `ps` elsewhere."""
    if os.name == "nt":
        done = _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE_SCRIPT], False,
                    capture_output=True, stdin=subprocess.DEVNULL, timeout=TABLE_TIMEOUT_SECONDS)
        if done.returncode != 0:
            raise OSError("process table: powershell exit %d" % done.returncode)
        rows = parse_table(done.stdout.decode("utf-8", errors="replace"))
        if not rows:
            raise OSError("process table: empty")
        return rows
    # etimes (elapsed seconds) gives an approximate creation time; whole-second resolution fits the tolerances.
    done = _run(["ps", "-axo", "pid=,ppid=,etimes=,args="], False, capture_output=True, stdin=subprocess.DEVNULL,
                timeout=TABLE_TIMEOUT_SECONDS)
    if done.returncode != 0:
        raise OSError("process table: ps exit %d" % done.returncode)
    now_ms = int(time.time() * 1000)
    rows = []
    for line in done.stdout.decode("utf-8", errors="replace").splitlines():
        parts = line.split(None, 3)
        if len(parts) < 3:
            continue
        try:
            pid, ppid, elapsed = int(parts[0]), int(parts[1]), int(parts[2])
        except ValueError:
            continue
        command = parts[3] if len(parts) > 3 else ""
        rows.append(ProcessRow(pid, ppid, now_ms - elapsed * 1000, os.path.basename(command.split(" ", 1)[0]), command))
    return rows


def kill_pid(pid):
    """Terminate one process by PID (never by name); a process that already ended is not an error."""
    if os.name == "nt":
        handle = _kernel32.OpenProcess(PROCESS_TERMINATE, False, pid)
        if not handle:
            return
        try:
            _kernel32.TerminateProcess(handle, 1)
        finally:
            _kernel32.CloseHandle(handle)
        return
    import signal
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _table_rows(table):
    return table() if callable(table) else list(table)


def read_ledger(path):
    """Return the valid entries of a ledger file; a missing file or a torn line is skipped."""
    entries = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    entry = json.loads(line)
                    entry = {"pid": int(entry["pid"]), "startedAtMs": int(entry["startedAtMs"]),
                             "owner": int(entry["owner"]), "command": str(entry.get("command", ""))}
                except (ValueError, KeyError, TypeError):
                    continue
                entries.append(entry)
    except OSError:
        pass
    return entries


def _is_same_process(row, started_at_ms):
    """The live process with the ledger pid is the recorded one, not a later process that reused the pid."""
    return (started_at_ms - CREATED_BEFORE_START_LIMIT_MS <= row.created_ms
            <= started_at_ms + CREATED_AFTER_START_TOLERANCE_MS)


def _descendants(roots, rows):
    """Return {pid: depth} of the processes below `roots` through ppid links; a child created before its parent has a
    reused ppid and is skipped."""
    by_parent = collections.defaultdict(list)
    for row in rows:
        by_parent[row.ppid].append(row)
    by_pid = {row.pid: row for row in rows}
    found = {}
    stack = [(pid, 0) for pid in roots]
    while stack:
        pid, depth = stack.pop()
        parent = by_pid.get(pid)
        if parent is None:
            continue
        for child in by_parent.get(pid, ()):
            if child.pid in found or child.pid in roots or child.pid == pid or child.created_ms < parent.created_ms:
                continue
            found[child.pid] = depth + 1
            stack.append((child.pid, depth + 1))
    return found


def _protected_pids(rows):
    """The calling process and its ancestors are never killed."""
    by_pid = {row.pid: row for row in rows}
    protected = set()
    pid = os.getpid()
    while pid in by_pid and pid not in protected:
        protected.add(pid)
        pid = by_pid[pid].ppid
    protected.add(os.getpid())
    return protected


def ledger_targets(entries, rows):
    """Return the pids to kill for these ledger entries, leaf first: the live recorded processes (pid reuse excluded)
    and their descendants."""
    by_pid = {row.pid: row for row in rows}
    roots = {}
    for entry in entries:
        row = by_pid.get(entry["pid"])
        if row is not None and _is_same_process(row, entry["startedAtMs"]):
            roots[row.pid] = 0
    below = _descendants(set(roots), rows)
    depths = dict(roots)
    for pid, depth in below.items():
        depths[pid] = max(depth, depths.get(pid, 0))
    protected = _protected_pids(rows)
    return [pid for pid, _ in sorted(depths.items(), key=lambda item: (-item[1], item[0])) if pid not in protected]


def sweep(ledger_path, owner=None, table=read_process_table, kill=kill_pid, now=lambda: int(time.time() * 1000)):
    """Kill what the ledger recorded and is still alive, plus its descendants, leaf first; return the killed pids.

    A ledger entry (only those of `owner` when given) is killed only if a live process with that pid exists and was
    created within [startedAtMs - 60 s, startedAtMs + 2 s]; a pid reused by a later process is never touched. Kills go
    by PID only.
    """
    current = now()
    entries = [entry for entry in read_ledger(ledger_path)
               if (owner is None or entry["owner"] == owner)
               and entry["startedAtMs"] <= current + CREATED_AFTER_START_TOLERANCE_MS]
    if not entries:
        return []
    targets = ledger_targets(entries, _table_rows(table))
    for pid in targets:
        kill(pid)
    return targets


def kill_descendants(pid, table=read_process_table, kill=kill_pid):
    """Kill every descendant of `pid` (the run's own children), leaf first; return the killed pids."""
    rows = _table_rows(table)
    protected = _protected_pids(rows)
    below = _descendants({pid}, rows)
    targets = [child for child, _ in sorted(below.items(), key=lambda item: (-item[1], item[0])) if child not in protected]
    for child in targets:
        kill(child)
    return targets


# ---------------------------------------------------------------------------------------------------------------------
# Runtime guard


class RunGuard:
    """Watch a test run: stop it when it opens console windows or keeps too many recorded processes alive.

    Every `interval` seconds it reads the process table and calls `abort(message)` when either
    (a) more than MAX_NEW_CONSOLE_WINDOWS live `OpenConsole.exe -Embedding` processes were created after the run
        started, or live conhost.exe processes created after the start exceed MAX_LIVE_STARTED +
        MAX_NEW_CONSOLE_WINDOWS (each live hidden console has one conhost.exe); or
    (b) the live ledger-recorded processes plus their descendants exceed MAX_LIVE_STARTED.
    It only watches on Windows, where the console hosts exist.
    """

    def __init__(self, ledger_path, started_at_ms, abort, table=read_process_table, sleep=time.sleep,
                 interval=GUARD_INTERVAL_SECONDS, windows=None):
        self.ledger_path = ledger_path
        self.started_at_ms = started_at_ms
        self.abort = abort
        self.table = table
        self.sleep = sleep
        self.interval = interval
        self.windows = os.name == "nt" if windows is None else windows
        self.stopped = threading.Event()
        self.thread = None

    def violation(self):
        """Return a message naming the newest offending command line, or None when the run is within bounds."""
        rows = _table_rows(self.table)
        newest = lambda found: max(found, key=lambda row: row.created_ms)
        windows = [row for row in rows if row.name.lower() == "openconsole.exe" and "-Embedding" in row.command
                   and row.created_ms > self.started_at_ms]
        if len(windows) > MAX_NEW_CONSOLE_WINDOWS:
            return ("%d new console windows (OpenConsole.exe -Embedding) opened since the run started, limit %d; newest: %s. "
                    "A process was started without CREATE_NO_WINDOW; start it through base/tools/process-spawn.py."
                    % (len(windows), MAX_NEW_CONSOLE_WINDOWS, newest(windows).command))
        hosts = [row for row in rows if row.name.lower() == "conhost.exe" and row.created_ms > self.started_at_ms]
        if len(hosts) > MAX_LIVE_STARTED + MAX_NEW_CONSOLE_WINDOWS:
            return ("%d console hosts (conhost.exe) were created since the run started and are alive, limit %d; newest: %s"
                    % (len(hosts), MAX_LIVE_STARTED + MAX_NEW_CONSOLE_WINDOWS, newest(hosts).command))
        by_pid = {row.pid: row for row in rows}
        entries = read_ledger(self.ledger_path)
        live = set(ledger_targets(entries, rows)) - _protected_pids(rows)
        if len(live) > MAX_LIVE_STARTED:
            return ("%d live processes started by the run (with their children), limit %d; newest: %s"
                    % (len(live), MAX_LIVE_STARTED, newest([by_pid[pid] for pid in live]).command))
        return None

    def check(self):
        """One table read; call abort when over a bound and return the message."""
        if not self.windows:
            return None
        try:
            message = self.violation()
        except (OSError, subprocess.SubprocessError):
            return None  # An unreadable table is no evidence of a leak; the next read tries again.
        if message:
            self.abort(message)
        return message

    def loop(self):
        while not self.stopped.is_set():
            self.sleep(self.interval)
            if self.stopped.is_set():
                return
            if self.check():
                return

    def start(self):
        """Run the loop in a daemon thread (on Windows only)."""
        if self.windows:
            self.thread = threading.Thread(target=self.loop, name="run-guard", daemon=True)
            self.thread.start()

    def stop(self):
        self.stopped.set()


def abort_run(message, ledger_path, table=read_process_table, kill=kill_pid, exit_fn=os._exit):
    """Stop the whole run: report why, sweep the ledger, kill the run's own descendants, exit with GUARD_EXIT_CODE."""
    sys.stderr.write("RUN ABORTED by the process guard: %s\n" % message)
    sys.stderr.flush()
    try:
        sweep(ledger_path, table=table, kill=kill)
        kill_descendants(os.getpid(), table=table, kill=kill)
    finally:
        try:
            os.remove(ledger_path)
        except OSError:
            pass
        exit_fn(GUARD_EXIT_CODE)
