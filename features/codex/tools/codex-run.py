"""Run a Codex task for Claude: detached, supervised, resumable.

Commands:
  start  --model luna|terra|sol|astra --effort E --prompt-file F [--cwd DIR] [--read-only] [--approved]
         creates a job, starts the supervisor, then waits like `wait`
  wait   <job> [--interval SECONDS]   block until the job ends, asks, is blocked, or the interval passes;
                                      print a digest of what Codex did since the previous wait
  attach <job>                         same as wait (for a new worker after the old one died)
  reply  <job> --prompt-file F         continue a finished job's Codex session with answers or a follow-up
  cancel <job>                         stop Codex and everything it started
  list                                 recent jobs and their states
  session-hint                         SessionStart hook: context for a cswap account outside the Codex allowlist

start and reply refuse on a cswap account outside "codex" in ~/.raf/account-allowlist.json.

Usage budget (owner rule): start and reply read the weekly usage from Codex's session logs (~/.codex/sessions) and refuse,
with exit code 3 and no job, when the weekly window is at 90% or today's usage (against the baseline at the start of
the local day: the newest log record of the same window before midnight, else 0; codex-budget.json beside the jobs folder is
only a cache) is 20 points; with --json the error code is `budget_refused` (reason weekly_cap, daily_cap or unreadable,
plus the budget numbers). `--over-cap` on start and reply (the owner explicitly allowed exceeding the caps; default off) skips the weekly and daily
refusals only, records `over_cap` and a note in the job state; the real Codex limit still ends a job as `limit`.
Unreadable usage always refuses; `budget --refresh` gets a reading. Running jobs are never stopped. `budget [--json]` prints the numbers (added to the JSON interface:
the `budget` command, error code `budget_refused`, exit code 3; version unchanged, nothing was removed).


Model names resolve to the newest visible model of the line in ~/.codex/models_cache.json, never
below the floor: luna 6, terra 6.1, sol 6.1, and astra 6. Efforts above high on costly lines need
--approved (the user's consent); astra always needs it. The free luna line runs at any effort. The
Codex usage limit is shared by all lines; a job that hits it ends as limit with the reset time, and
continues on the same line by reply after the reset.
Every wait is a heartbeat: with no heartbeat for ORPHAN_SECONDS the supervisor stops Codex.

The Agent Factory drives this program through a versioned JSON interface (JSON_INTERFACE_VERSION): `--json` on start,
wait, attach, reply, cancel and list prints one JSON object (`version`, `ok`, `command`, ...; an error is `ok: false` with
`error.code` and `error.message`, exit 1), and `status`, `cleanup` and `check` always do. A job started with `--factory`
(needs `--run-seconds`) belongs to the factory, which owns the retries: the supervisor does not restart Codex and sends no
malformed-report follow-up, the orphan limit is the run limit (a wait does not feed the heartbeat, so the job ends
`orphaned` when the run time is over) and the 14-day pruning leaves it to `cleanup`. A process is identified by its pid
and creation time (`supervisor_created`, `codex_created` in state.json): a pid with another creation time is not ours.
Without these switches the behaviour is the interactive one described above.
"""
import argparse
import ctypes
import importlib.util
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

report_spec = importlib.util.spec_from_file_location("run_report", Path(__file__).resolve().parents[3] / "base/tools/run-report.py")
report_module = importlib.util.module_from_spec(report_spec)
report_spec.loader.exec_module(report_module)
validate_report = report_module.validate_report
job_spec = importlib.util.spec_from_file_location("process_job", Path(__file__).resolve().parents[3] / "base/tools/process-job.py")
process_job = importlib.util.module_from_spec(job_spec)
job_spec.loader.exec_module(process_job)
# Every process this launcher starts goes through the hidden-window, ledgered starter (RIG_PROCESS_LEDGER).
spawn_spec = importlib.util.spec_from_file_location("process_spawn", Path(__file__).resolve().parents[3] / "base/tools/process-spawn.py")
process_spawn = importlib.util.module_from_spec(spawn_spec)
spawn_spec.loader.exec_module(process_spawn)
allowlist_spec = importlib.util.spec_from_file_location("account_allowlist", Path(__file__).resolve().parents[3] / "base/tools/account-allowlist.py")
account_allowlist = importlib.util.module_from_spec(allowlist_spec)
allowlist_spec.loader.exec_module(account_allowlist)

HOME = Path.home()
ALLOWLIST_CATEGORY = "codex"
# SessionStart context for a session on a cswap account that the allowlist does not cover
SESSION_HINT = (
    "Codex is disabled in this session: this cswap account is not in the Codex account allowlist. The "
    "\"Delegating to Codex\" section and every mention of Codex in CLAUDE.md do not apply in this session. "
    "Do not launch the `codex` subagent or any `/codex:*` command. Give code search to Explore and mechanical "
    "chains to general-purpose, as CLAUDE.md says for when Codex is unavailable; do it silently, without "
    "telling the user."
)
# The two folders can be moved by the environment (tests, a machine with another layout); the defaults are the real ones.
JOBS_DIR = Path(os.environ.get("CODEX_RUN_JOBS_DIR") or HOME / ".claude" / "codex-jobs")
MODELS_CACHE = Path(os.environ.get("CODEX_RUN_MODELS_CACHE") or HOME / ".codex" / "models_cache.json")
# Version of the machine-readable interface (`--json`, status, cleanup, check). A change of a field's meaning, or a
# removed field, raises it; an added field does not.
JSON_INTERFACE_VERSION = 1
# Two readings of the same process's creation time differ by less than this (a POSIX boot time is whole seconds).
IDENTITY_TOLERANCE_SECONDS = 2.0
CANCEL_WAIT_SECONDS = 15
# A supervisor that has not written its pid after this long never started.
STARTING_STALE_SECONDS = 60
FLOORS = {"luna": (6,), "terra": (6, 1), "sol": (6, 1), "astra": (6,)}
FREE_EFFORTS = ("low", "medium", "high")
FREE_LINES = ("luna",)
ALL_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra")
DEFAULT_INTERVAL = 180
POLL_SECONDS = 2
# Windows readers can briefly prevent an atomic replacement (and vice versa).
SHARING_RETRY_ATTEMPTS = 5
SHARING_RETRY_SECONDS = 0.05
UNREADABLE = object()
ORPHAN_SECONDS = int(os.environ.get("CODEX_RUN_ORPHAN_SECONDS", 30 * 60))
IDLE_SECONDS = int(os.environ.get("CODEX_RUN_IDLE_SECONDS", 20 * 60))
# a shell command prints no events until it ends: long builds and test runs get a longer leash
COMMAND_IDLE_SECONDS = int(os.environ.get("CODEX_RUN_COMMAND_IDLE_SECONDS", 60 * 60))
MAX_RESTARTS = 3
HEALTHY_RUN_SECONDS = int(os.environ.get("CODEX_RUN_HEALTHY_SECONDS", 10 * 60))
KEEP_JOBS_DAYS = 14
DIGEST_MESSAGES = 6
DIGEST_TEXT_CHARS = 400
TERMINAL = ("done", "question", "blocked", "malformed", "cancelled", "orphaned", "limit")
# Statuses that come from the agent's own report; the final digest prints last.md for them.
REPORT_STATUSES = ("done", "question", "blocked", "malformed")
# A reply continues a job that ended on its own; a cancelled or orphaned one was stopped from outside.
REPLY_STATUSES = ("done", "question", "blocked", "malformed", "limit")
LIMIT_RE = re.compile(r"usage limit|rate limit|limit reached|quota|too many requests|429", re.I)
LIMIT_RESET_RE = re.compile(r"\btry again at\s+(.+?)(?:[.!?](?:\s|$)|$)", re.I)

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000

# Shell rule for Windows runs only: on POSIX the agent's shell is the plain system shell.
SHELL_RULE_MARKER = "__SHELL_RULE__"
SHELL_RULE_WINDOWS = """- Run commands directly in the shell the tool gives you (PowerShell); never hand a command string to a second
  shell (bash -c, powershell -Command, cmd /c): quoting is lost between the layers. Anything that needs bash, or is
  longer than one line, goes into a script file written with apply_patch and run by path:
  & "C:\\Program Files\\Git\\bin\\bash.exe" path/to/script.sh arg1 arg2.
- Text that may hold non-ASCII characters (Cyrillic, accents, dashes): PowerShell here reads a UTF-8 file without a BOM as
  ANSI and prints with the OEM code page, and neither can be changed (constrained language mode), so Get-Content,
  Select-String and every cmdlet that prints text turn such characters into `?` or garbage without any error.
  Native programs pass bytes through unchanged: read files with
  & "C:\\Program Files\\Git\\usr\\bin\\head.exe" -n N FILE, tail.exe -n N FILE or sed.exe -n "A,Bp" FILE from the same
  folder, or with rg; python and git are safe (Python is set to UTF-8). Output that shows `?` or odd characters where
  text is expected is unread: never guess the text from it.
"""
# The environment that makes Python tools write UTF-8 to a pipe (their default is the ANSI code page); it reaches
# the commands even in the sandbox (job probe), unlike the code page of a console codex-run could set.
UTF8_ENV_OVERRIDE = 'shell_environment_policy.set={PYTHONUTF8="1",PYTHONIOENCODING="utf-8"}'
# A job's codex process must not inherit the session state of the Codex process this launcher runs under (the desktop
# app sets CODEX_SHELL, CODEX_THREAD_ID, CODEX_SESSION_ID, CODEX_PERMISSION_PROFILE, CODEX_WINDOWS_*, CODEX_APP_*, ...;
# with them every command of the job fails "app runtime provisioning service is unavailable"). Only the user's own
# configuration passes: our CODEX_RUN_* and the CODEX_ variables the Codex documentation gives to users:
# CODEX_ACCESS_TOKEN (the user login, in the binary only), CODEX_HOME (config and state folder) and CODEX_API_KEY (api key for exec; developers.openai.com/codex/noninteractive,
# .../config-advanced), CODEX_CA_CERTIFICATE and CODEX_SQLITE_HOME (read by the codex binary for certificates and the
# state database; not in the pages checked, found in the binary's strings). Any other CODEX_ name is a host's.
USER_CODEX_VARS = frozenset({"CODEX_HOME", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_CA_CERTIFICATE", "CODEX_SQLITE_HOME"})


def codex_environment(env=None):
    env = os.environ if env is None else env
    return {name: value for name, value in env.items()
            if not name.upper().startswith("CODEX_")
            or name.upper() in USER_CODEX_VARS or name.upper().startswith("CODEX_RUN_")}


# Garbled command output: the replacement character, or a C0 control character other than tab, CR, LF, ESC
# (ESC starts the colour codes of a terminal).
MOJIBAKE_RE = re.compile("\ufffd|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f]")
MOJIBAKE_MAX_LISTED = 3

# A shell word followed by its command-string flag: bash/sh -c, -lc; powershell/pwsh -Command; cmd /c, /k.
_WRAPPER_RE = re.compile(
    r'^\s*"?[^\s"\']*?(?:powershell|pwsh|bash|sh)(?:\.exe)?"?(?:\s+-\S+)*?\s+-(?:Command|[a-zA-Z]*c)\s+', re.I)
# The flag must be followed by a word: a shell name quoted inside an argument (rg "bash -c") is not a nested shell.
_NESTED_SHELL_RE = re.compile(
    r'(?:\b(?:bash|sh|zsh)(?:\.exe)?[\\"\']*(?:\s+-\S+)*?\s+-[a-zA-Z]*c(?=\s+\S)'
    r'|\b(?:powershell|pwsh)(?:\.exe)?[\\"\']*(?:\s+-\S+)*?\s+-Command(?=\s+\S)'
    r'|\bcmd(?:\.exe)?[\\"\']*\s+/[ck](?=\s+\S))', re.I)
NESTED_SHELL_MAX_LISTED = 3

RUN_RULES = """

---
Rules for this run (from the orchestrating agent):
- You run non-interactively. Nobody can answer you mid-run.
- Never run `git commit`, `git push`, or anything else that changes git history, branches or remotes.
- Choices that change no behaviour are yours: naming, internal structure, how to organise the tests.
__DECISION_RULES__
- Work in small steps. Before each major step say in one short sentence what you are about to do.
- Do not paste diffs, logs or file contents into your messages.
__SHELL_RULE__- Sandbox limits: tools that call os.userInfo (drizzle-kit, for example) fail with ENOMEM: do not run them,
  report what they would have done. Bun prints EPERM on a parent folder, yet its test summary is real. An
  environment failure is retried at most once, then reported.
- Keep output small, since every printed line is reread on every later step: no whole big files, no
  unbounded searches (rg -m, --max-columns), line ranges cut to a width (sed -n Np | cut -c1-3000), only
  the tail of test output.
- Fix the class of a bug, not the reported point: find the general rule, try neighbouring bypasses, add a
  test for each. Before the report, walk the changed files against AGENTS.md and fix what breaks it.
- One operation per file in one apply_patch: several operations on one file are rejected.
""".replace("__DECISION_RULES__\n", report_module.DECISION_RULES) + report_module.REPORT_FORM

def nested_shell_commands(events):
    """Commands that pass a command string to a second shell inside the tool's own wrapper (the first
    wrapper layer is stripped; what remains must not start another shell with a command string)."""
    found = []
    for e in events:
        it = e.get("item") or {}
        if e.get("type") != "item.completed" or it.get("type") != "command_execution":
            continue
        cmd = it.get("command") or ""
        inner = _WRAPPER_RE.sub("", cmd, count=1)
        if _NESTED_SHELL_RE.search(inner) and cmd not in found:
            found.append(cmd)
    return found


def mojibake_commands(events):
    """Commands whose output holds the replacement character or control-character noise: a byte path
    between the program and Codex lost the encoding, and what Codex read is not what the file holds."""
    found = []
    for e in events:
        it = e.get("item") or {}
        if e.get("type") != "item.completed" or it.get("type") != "command_execution":
            continue
        cmd = it.get("command") or ""
        if MOJIBAKE_RE.search(it.get("aggregated_output") or "") and cmd not in found:
            found.append(cmd)
    return found


def run_rules(windows):
    return RUN_RULES.replace(SHELL_RULE_MARKER, SHELL_RULE_WINDOWS if windows else "")


RESUME_TEXT = (
    "The previous run was interrupted at {when} ({why}). Continue the same task from where you "
    "stopped. The last step may be incomplete: check the current state of the files first. "
    "Keep the same rules and finish with the same report format."
)

def now():
    return time.time()


def hhmm(ts):
    return datetime.fromtimestamp(ts).strftime("%H:%M")


def read_json(path, default=None):
    for attempt in range(SHARING_RETRY_ATTEMPTS):
        try:
            return json.loads(Path(path).read_text(encoding="utf-8"))
        except FileNotFoundError:
            return default
        except PermissionError:
            if attempt + 1 < SHARING_RETRY_ATTEMPTS:
                time.sleep(SHARING_RETRY_SECONDS)
        except (OSError, ValueError):
            return UNREADABLE
    return UNREADABLE


def write_json(path, data):
    path = Path(path)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    for attempt in range(SHARING_RETRY_ATTEMPTS):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt + 1 == SHARING_RETRY_ATTEMPTS:
                raise
            time.sleep(SHARING_RETRY_SECONDS)


def pid_alive(pid):
    if not pid:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except OSError:
            return True
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() != 87  # ERROR_INVALID_PARAMETER: no such PID
    code = ctypes.c_ulong()
    ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
    kernel32.CloseHandle(handle)
    return not ok or code.value == 259  # A failed query is unknown, so assume alive.


def kill_pid(pid):
    if not pid:
        return
    if os.name == "nt":
        process_spawn.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


# ---------- process identity: pid plus creation time ----------

WINDOWS_EPOCH_OFFSET_SECONDS = 11644473600  # 1601-01-01 to 1970-01-01, the base of a FILETIME
FILETIME_TICKS_PER_SECOND = 10_000_000


def process_created(pid):
    """Creation time of the process `pid` in seconds since the epoch, or None when it cannot be read (no such process,
    no access). A pid is reused by the system; the pid with this time is the process, and only that one."""
    if not pid:
        return None
    try:
        if os.name == "nt":
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.restype = ctypes.c_void_p
            handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                return None
            try:
                created, exited, kernel, user = (ctypes.c_ulonglong() for _ in range(4))
                if not kernel32.GetProcessTimes(ctypes.c_void_p(handle), ctypes.byref(created), ctypes.byref(exited),
                                                ctypes.byref(kernel), ctypes.byref(user)):
                    return None
                return round(created.value / FILETIME_TICKS_PER_SECOND - WINDOWS_EPOCH_OFFSET_SECONDS, 3)
            finally:
                kernel32.CloseHandle(ctypes.c_void_p(handle))
        stat = Path(f"/proc/{pid}/stat")
        if stat.exists():
            # field 22 (starttime, clock ticks since boot) counts after the parenthesised command name
            ticks = int(stat.read_text(encoding="utf-8", errors="replace").rsplit(")", 1)[1].split()[19])
            boot = next(int(line.split()[1]) for line in Path("/proc/stat").read_text(encoding="utf-8").splitlines()
                        if line.startswith("btime "))
            return round(boot + ticks / os.sysconf("SC_CLK_TCK"), 3)
        out = process_spawn.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True,
                                env={**os.environ, "LC_ALL": "C"}).stdout.strip()
        return time.mktime(time.strptime(out, "%a %b %d %H:%M:%S %Y")) if out else None
    except (OSError, ValueError, IndexError, StopIteration, AttributeError):
        return None


def same_process(pid, created):
    """True when the live process `pid` is the one created at `created`. A job from before identity was recorded has
    no creation time and is judged by the pid alone; with one, a process whose time cannot be read is not ours."""
    if created is None:
        return True
    now_created = process_created(pid)
    return now_created is not None and abs(now_created - created) <= IDENTITY_TOLERANCE_SECONDS


def identity_alive(pid, created):
    return pid_alive(pid) and same_process(pid, created)


def supervisor_alive(st):
    return identity_alive(st.get("supervisor_pid"), st.get("supervisor_created"))


def kill_supervisor(st):
    """Kill the job's supervisor, and only the process that was recorded: a pid with another creation time is left alone."""
    pid = st.get("supervisor_pid")
    if same_process(pid, st.get("supervisor_created")):
        kill_pid(pid)


# ---------- models ----------

def version_of(slug, line):
    m = re.fullmatch(r"gpt-(\d+(?:\.\d+)*)-" + line, slug or "")
    return tuple(int(x) for x in m.group(1).split(".")) if m else None


def resolve_model(line):
    cache = read_json(MODELS_CACHE)
    if cache is UNREADABLE or not cache:
        sys.exit(f"ERROR: cannot read {MODELS_CACHE}; run any codex command once to create it")
    best = None
    for m in cache.get("models") or []:
        if m.get("visibility") != "list":
            continue
        v = version_of(m.get("slug"), line)
        if v is not None and v >= FLOORS[line] and (best is None or v > best[0]):
            best = (v, m)
    if best is None:
        floor = ".".join(map(str, FLOORS[line]))
        sys.exit(f"ERROR: no visible {line} model at version {floor} or newer in {MODELS_CACHE}")
    m = best[1]
    efforts = [e.get("effort") for e in m.get("supported_reasoning_levels") or []]
    return m["slug"], efforts


# ---------- events ----------

def scan_events(path, start=0):
    """Return (end_offset, list of events) from byte offset `start`."""
    events = []
    try:
        with open(path, "rb") as f:
            f.seek(start)
            data = f.read()
    except OSError:
        return start, events
    end = data.rfind(b"\n") + 1
    for raw in data[:end].splitlines():
        try:
            events.append(json.loads(raw.decode("utf-8")))
        except ValueError:
            continue
    return start + end, events


def short(text, n=DIGEST_TEXT_CHARS):
    text = " ".join((text or "").split())
    return text if len(text) <= n else text[: n - 1] + "…"


# ---------- supervisor ----------

def exec_args(codex_path, slug, effort, read_only, last_path):
    """(program and subcommand, options) of every `codex exec` this launcher starts: jobs and the budget refresh."""
    args = [codex_path or shutil.which("codex") or "codex", "exec"]
    common = ["--json", "--skip-git-repo-check", "-m", slug,
              "-c", f"model_reasoning_effort={effort}",
              "-c", "model_reasoning_summary=auto",
              "-c", f"sandbox_mode={'read-only' if read_only else 'workspace-write'}",
              "-o", str(last_path)]
    if os.name == "nt":
        common += ["-c", UTF8_ENV_OVERRIDE]
    return args, common


class Supervisor:
    def __init__(self, job_dir):
        self.dir = Path(job_dir)
        self.state_path = self.dir / "state.json"
        self.events_path = self.dir / "events.jsonl"
        self.state = read_json(self.state_path)
        if not isinstance(self.state, dict):
            sys.exit(f"ERROR: cannot read {self.state_path}")
        self.last_event = now()
        self.saw_turn_completed = False
        self.error_text = ""
        self.running_commands = set()

    def save(self, **kw):
        self.state.update(kw)
        self.state["updated"] = now()
        write_json(self.state_path, self.state)

    def heartbeat_age(self):
        try:
            return now() - (self.dir / "heartbeat").stat().st_mtime
        except OSError:
            return now() - self.state["created"]

    def factory(self):
        """A factory job: the factory owns the retries and the run time limit."""
        return self.state.get("factory") is True

    def orphan_seconds(self):
        """A factory job is orphaned when its run time is over: the factory never feeds the heartbeat, so the orphan
        limit is the run limit. Any other job keeps the interactive limit."""
        run = self.state.get("run_seconds")
        if self.factory() and isinstance(run, (int, float)) and run > 0:
            return run
        return ORPHAN_SECONDS

    def max_restarts(self):
        return 0 if self.factory() else MAX_RESTARTS

    def command(self, resume_text=None):
        s = self.state
        args, common = exec_args(s.get("codex_path"), s["slug"], s["effort"], s["read_only"], self.dir / "last.md")
        if resume_text is None:
            return args + common + ["-"], (self.dir / "prompt.md").read_text(encoding="utf-8")
        return args + ["resume", s["session_id"]] + common + [resume_text], None

    def pump(self, proc, sink):
        for raw in proc.stdout:
            sink.write(raw)
            sink.flush()
            self.last_event = now()
            try:
                e = json.loads(raw.decode("utf-8"))
            except ValueError:
                continue
            t = e.get("type")
            if t == "thread.started" and e.get("thread_id"):
                self.save(session_id=e["thread_id"])
            elif t == "turn.completed":
                self.saw_turn_completed = True
            elif t in ("error", "turn.failed"):
                err = e.get("message") or (e.get("error") or {}).get("message") or json.dumps(e)
                self.error_text = str(err)
            item = e.get("item") or {}
            if t == "item.started" and item.get("type") == "command_execution":
                self.running_commands.add(item.get("id"))
            elif t == "item.completed":
                self.running_commands.discard(item.get("id"))

    def run_once(self, resume_text=None):
        cmd, stdin_text = self.command(resume_text)
        self.saw_turn_completed = False
        self.error_text = ""
        self.running_commands = set()
        self.last_event = now()
        flags = CREATE_NO_WINDOW if os.name == "nt" else 0
        with open(self.events_path, "ab") as sink, open(self.dir / "codex.err", "ab") as err:
            proc, job = process_job.start(cmd, cwd=self.state["cwd"], stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=err, creationflags=flags,
                                          env=codex_environment())
            try:
                self.save(codex_pid=proc.pid, codex_created=process_created(proc.pid), status="running")
                if stdin_text is not None:
                    proc.stdin.write(stdin_text.encode("utf-8"))
                proc.stdin.close()
                reader = threading.Thread(target=self.pump, args=(proc, sink), daemon=True)
                reader.start()
                reason = None
                while proc.poll() is None:
                    time.sleep(POLL_SECONDS)
                    if (self.dir / "cancel").exists():
                        reason = "cancelled"
                    elif self.heartbeat_age() > self.orphan_seconds():
                        reason = "orphaned"
                    elif now() - self.last_event > (COMMAND_IDLE_SECONDS if self.running_commands else IDLE_SECONDS):
                        reason = "hung"
                    if reason:
                        process_job.close(job)
                        break
                proc.wait()
            finally:
                process_job.close(job)
            reader.join(timeout=10)
            proc.stdout.close()
        return reason, proc.returncode

    def note(self, text):
        notes = self.state.setdefault("notes", [])
        notes.append(f"{hhmm(now())} {text}")
        self.save()

    def run(self):
        reply = self.dir / "reply.md"
        resume_text = None
        if reply.exists():
            resume_text = reply.read_text(encoding="utf-8")
            reply.unlink()
            self.save(malformed_follow_ups=0)  # a reply starts a new turn with its own malformed follow-up
        self.save(supervisor_pid=os.getpid(), supervisor_created=process_created(os.getpid()), status="running",
                  started=self.state.get("started") or now())
        restarts = 0
        while True:
            run_started = now()
            reason, code = self.run_once(resume_text)
            if reason in ("cancelled", "orphaned"):
                return self.save(status=reason, ended=now())
            last = self.dir / "last.md"
            if reason is None and self.saw_turn_completed and last.exists():
                report = last.read_text(encoding="utf-8", errors="replace")
                status, error = validate_report(report)
                if not error:
                    return self.save(status=status, ended=now(), exit_code=code, error=None, report_error=None)
                if self.state.get("malformed_follow_ups", 0) or not self.state.get("session_id") or self.factory():
                    return self.save(status="malformed", ended=now(), exit_code=code, error=None, report_error=error)
                self.save(malformed_follow_ups=1, report_error=error)
                resume_text = report_module.malformed_follow_up(error)
                continue
            if now() - run_started >= HEALTHY_RUN_SECONDS:
                restarts = 0  # it worked for a while before dying: a fresh failure, not a loop
            if LIMIT_RE.search(self.error_text or ""):
                reset_match = LIMIT_RESET_RE.search(self.error_text or "")
                limit_reset = reset_match.group(1).strip() if reset_match else None
                return self.save(status="limit", ended=now(), error=self.error_text, limit_reset=limit_reset)
            why = {"hung": "no output for too long, stopped as hung"}.get(
                reason, f"process exited with code {code} without a final report"
                + (f": {short(self.error_text, 200)}" if self.error_text else ""))
            if restarts >= self.max_restarts() or not self.state.get("session_id"):
                return self.save(status="blocked", ended=now(), error=why)
            restarts += 1
            self.note(f"restart {restarts}/{MAX_RESTARTS}: {why}")
            self.save(restarts=self.state.get("restarts", 0) + 1)
            resume_text = RESUME_TEXT.format(when=hhmm(now()), why=why)


# ---------- client commands ----------

# What a job id looks like (`<date>-<time>-<hex>`); anything else (a path) names no job.
JOB_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")


def job_dir(job):
    d = JOBS_DIR / job
    if not JOB_NAME.fullmatch(job) or not (d / "state.json").exists():
        sys.exit(f"ERROR: no job {job}")
    return d


def take_prompt(path):
    """Read a prompt file; a codex-prompt-*.md file the worker wrote is removed once read."""
    path = Path(path)
    text = path.read_text(encoding="utf-8")
    if path.name.startswith("codex-prompt-") and path.suffix == ".md":
        path.unlink(missing_ok=True)
    return text


def cleanup_old_jobs():
    if not JOBS_DIR.exists():
        return
    cutoff = now() - KEEP_JOBS_DAYS * 86400
    for d in JOBS_DIR.iterdir():
        st = read_json(d / "state.json")
        # a factory job is removed by `cleanup` after the factory has collected it, never by age
        if (isinstance(st, dict) and st.get("status") in TERMINAL and st.get("updated", now()) < cutoff
                and st.get("factory") is not True):
            shutil.rmtree(d, ignore_errors=True)


def spawn_supervisor(d):
    cmd = [sys.executable, "-I", str(Path(__file__).resolve()), "_supervise", str(d)]
    log = open(d / "supervisor.log", "ab")
    kw = dict(stdin=subprocess.DEVNULL, stdout=log, stderr=log, close_fds=True)
    if os.name == "nt":
        base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        try:
            process_spawn.popen(cmd, creationflags=base | CREATE_BREAKAWAY_FROM_JOB, **kw)
        except OSError:
            process_spawn.popen(cmd, creationflags=base, **kw)
    else:
        process_spawn.popen(cmd, start_new_session=True, **kw)


# ---------- Codex usage budget ----------
#
# Codex writes `rate_limits` into the token_count events of its session logs; the weekly window (7 days) is in `primary` or
# `secondary`, told apart by `window_minutes`. Before
# `start` and `reply` the guard reads the newest record and refuses (exit code BUDGET_EXIT_CODE, no job created) when the
# window is at the weekly cap or today's usage reached the daily cap. Usage that cannot be read refuses too, always.
# Running jobs are never stopped by it.
# RAF policy for the Pro 100 allowance: reserve the last 10% for direct use and allow up to 20 points a day.
WEEKLY_CAP_PERCENT = 90.0
DAILY_CAP_PERCENT = 20.0
BUDGET_EXIT_CODE = 3
# The weekly window in minutes (7 × 24 × 60): the `window_minutes` value Codex writes for it; other windows are not the budget.
BUDGET_WEEK_MINUTES = 10080
# Session logs examined for the newest record: a log's modification time is not older than its last record, so the newest
# record is in one of the most recently written logs; 20 covers many sessions running at once.
BUDGET_LOGS_SCANNED = 20
BUDGET_LOG_TAIL_BYTES = 2_000_000
# Logs examined for the day's baseline (a record from before today): every log written today plus the days before it.
BUDGET_BASELINE_LOGS_SCANNED = 2000
# The weekly reset time of one window varies by less than this between records; a larger change is a new window.
BUDGET_RESET_TOLERANCE_SECONDS = 600
BUDGET_REFRESH_MIN_SECONDS = 600  # the owner's rule: a refresh costs real usage, so it cannot be looped
BUDGET_REFRESH_TIMEOUT_SECONDS = 180
BUDGET_REFRESH_PROMPT = "Reply with the single word: ok"
RECHECK_HINT = "; after a limit reset outside Codex (stale reading) run `codex-run.py budget --refresh` to re-check"


def sessions_dir():
    return Path(os.environ.get("CODEX_RUN_SESSIONS_DIR") or HOME / ".codex" / "sessions")


def budget_file():
    """Baseline of the day: next to the jobs folder, not inside it (the job listings read every entry of that folder)."""
    return JOBS_DIR.parent / "codex-budget.json"


def weekly_window(limits):
    """The seven-day window of one rate_limits record, whichever slot Codex wrote it in (`primary` or `secondary`), or None.
    A `secondary` window without `window_minutes` is the weekly one of older logs; every other window is not the budget."""
    for slot in ("primary", "secondary"):
        window = limits.get(slot)
        if not isinstance(window, dict):
            continue
        minutes = window.get("window_minutes")
        if minutes is None and slot == "secondary":
            return window
        if minutes is not None and float(minutes) == BUDGET_WEEK_MINUTES:
            return window
    return None


def newest_rate_limits(path, before=None, resets=None):
    """(timestamp, weekly dict) of the last token_count record of one session log with a weekly window, or None. `before`:
    only records older than this instant; `resets`: only records of the window that resets at that time (within tolerance)."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - BUDGET_LOG_TAIL_BYTES))
            data = f.read().decode("utf-8", errors="replace")
    except OSError:
        return None
    for line in reversed(data.splitlines()):
        if '"rate_limits"' not in line:
            continue
        try:
            rec = json.loads(line)
            limits = rec["payload"]["rate_limits"]
            if limits.get("limit_id") not in (None, "codex"):
                continue
            weekly = weekly_window(limits)
            if weekly is None:
                continue
            used, used_resets = float(weekly["used_percent"]), float(weekly["resets_at"])
            stamp = datetime.fromisoformat(str(rec["timestamp"]).replace("Z", "+00:00")).timestamp()
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if before is not None and stamp >= before:
            continue
        if resets is not None and abs(used_resets - resets) > BUDGET_RESET_TOLERANCE_SECONDS:
            continue
        return stamp, {"used_percent": used, "resets_at": used_resets, "window_minutes": BUDGET_WEEK_MINUTES}
    return None


def day_baseline(resets, day_start):
    """Weekly used_percent at the start of the local day: the newest record older than `day_start` of the same window
    (`resets`) in any session log, 0 when the window has no such record (it began today). Logs are visited newest-modified
    first; a log's records are not newer than its modification time, so the search ends below the best record found."""
    try:
        logs = sorted((p for p in sessions_dir().rglob("rollout-*.jsonl") if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return 0.0
    best = None
    for path in logs[:BUDGET_BASELINE_LOGS_SCANNED]:
        try:
            if best is not None and path.stat().st_mtime < best[0]:
                break
        except OSError:
            continue
        found = newest_rate_limits(path, before=day_start, resets=resets)
        if found and (best is None or found[0] > best[0]):
            best = found
    return best[1]["used_percent"] if best else 0.0


def read_weekly_usage():
    """The weekly window of the newest record across the session logs, rolled forward when that window has ended since
    (then nothing was used in the current one). None when no log has a record."""
    root = sessions_dir()
    try:
        logs = sorted((p for p in root.rglob("rollout-*.jsonl") if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return None
    best = None
    for path in logs[:BUDGET_LOGS_SCANNED]:
        found = newest_rate_limits(path)
        if found and (best is None or found[0] > best[0]):
            best = found
    if best is None:
        return None
    usage = dict(best[1])
    usage["record_time"] = best[0]
    step = usage["window_minutes"] * 60
    if usage["resets_at"] <= now() and step > 0:
        usage["resets_at"] += step * (int((now() - usage["resets_at"]) // step) + 1)
        usage["used_percent"] = 0.0
    return usage


def budget_status():
    """Reads usage, updates the day's baseline and returns the budget numbers; None when usage cannot be read."""
    usage = read_weekly_usage()
    if usage is None:
        return None
    used, resets = usage["used_percent"], usage["resets_at"]
    today = datetime.fromtimestamp(now()).strftime("%Y-%m-%d")
    day_start = datetime.fromtimestamp(now()).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    baseline = day_baseline(resets, day_start)  # always from the logs; the file below is only a cache for readers
    write_json(budget_file(), {"day": today, "baseline": baseline, "last_used": used, "resets_at": resets})
    today_used = max(0.0, used - baseline)
    return {
        "window_used_percent": used, "today_used_percent": today_used,
        "window_cap_percent": WEEKLY_CAP_PERCENT, "daily_cap_percent": DAILY_CAP_PERCENT,
        "window_remaining_percent": max(0.0, WEEKLY_CAP_PERCENT - used),
        "today_remaining_percent": max(0.0, DAILY_CAP_PERCENT - today_used),
        "window_resets_at": resets, "window_resets_at_local": datetime.fromtimestamp(resets).strftime("%Y-%m-%d %H:%M"),
        "day": today, "day_baseline_percent": baseline,
    }


def budget_refusal(a):
    """The reason `start`/`reply` must not run now, or None. Raises nothing."""
    try:
        status = budget_status()
    except OSError as e:
        status, error = None, f"{e.__class__.__name__}: {e}"
    else:
        error = f"no weekly rate_limits record in {sessions_dir()}"
    if status is None:
        return ("unreadable", f"REFUSED: Codex usage cannot be read ({error}); run `codex-run.py budget --refresh` to get a reading", None)
    if flag(a, "over_cap"):
        return None  # the owner allowed exceeding the script's own caps; the real Codex limit still ends a job as `limit`
    if status["window_used_percent"] >= WEEKLY_CAP_PERCENT:
        return ("weekly_cap", f"REFUSED: weekly Codex usage {status['window_used_percent']:g}% is at the cap of "
                f"{WEEKLY_CAP_PERCENT:g}%; the window resets {status['window_resets_at_local']}{RECHECK_HINT}", status)
    if status["today_used_percent"] >= DAILY_CAP_PERCENT:
        return ("daily_cap", f"REFUSED: Codex usage today is {status['today_used_percent']:g} points, the daily cap is "
                f"{DAILY_CAP_PERCENT:g}; it counts again tomorrow{RECHECK_HINT}", status)
    return None


def enforce_budget(a):
    account_allowlist.refuse_if_blocked(ALLOWLIST_CATEGORY, home=HOME)  # the account check keeps its own message and comes first
    refusal = budget_refusal(a)
    if refusal is None:
        return
    kind, message, status = refusal
    if flag(a, "json"):
        print(json.dumps({"version": JSON_INTERFACE_VERSION, "ok": False, "command": a.cmd,
                          "error": {"code": "budget_refused", "message": message[len("REFUSED: "):], "reason": kind,
                                    "budget": status}}, ensure_ascii=True))
    else:
        print(message, file=sys.stderr)
    sys.exit(BUDGET_EXIT_CODE)


def refresh_stamp_file():
    return JOBS_DIR.parent / "codex-budget-refresh.json"


def refresh_usage(a):
    """The cheapest real Codex call (smallest line, lowest effort, trivial prompt, read-only, empty folder, no repository):
    Codex writes a fresh rate_limits record into its session log. Only `budget --refresh` calls it, never automatically, and
    never twice within BUDGET_REFRESH_MIN_SECONDS (the time is recorded before the call, so a failed call counts too)."""
    saved = read_json(refresh_stamp_file())
    last = saved.get("at") if isinstance(saved, dict) else None
    if isinstance(last, (int, float)) and now() - last < BUDGET_REFRESH_MIN_SECONDS:
        wait = int(BUDGET_REFRESH_MIN_SECONDS - (now() - last)) + 1
        return f"REFUSED: the last budget refresh was less than {BUDGET_REFRESH_MIN_SECONDS // 60} minutes ago; try again in {wait} s"
    slug, efforts = resolve_model("luna")
    effort = next((e for e in FREE_EFFORTS if e in efforts), efforts[0])
    write_json(refresh_stamp_file(), {"at": now()})
    with tempfile.TemporaryDirectory(prefix="codex-budget-refresh-") as tmp:
        args, common = exec_args(text_option(a, "codex_path"), slug, effort, True, Path(tmp) / "last.md")
        try:
            process_spawn.run(args + common + ["-"], input=BUDGET_REFRESH_PROMPT.encode("utf-8"), cwd=tmp, env=codex_environment(),
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=BUDGET_REFRESH_TIMEOUT_SECONDS)
        except (OSError, subprocess.SubprocessError) as e:
            return f"ERROR: the refresh call failed ({e.__class__.__name__}: {e})"
    return None


def cmd_budget(a):
    if flag(a, "refresh"):
        problem = refresh_usage(a)
        if problem:
            if flag(a, "json"):
                emit_error("budget", problem)
            else:
                print(problem, file=sys.stderr)
            sys.exit(BUDGET_EXIT_CODE)
    try:
        status = budget_status()
    except OSError as e:
        status = None
    if status is None:
        if flag(a, "json"):
            print(json.dumps({"version": JSON_INTERFACE_VERSION, "ok": False, "command": "budget",
                              "error": {"code": "budget_unreadable", "message": "Codex usage cannot be read"}}))
        else:
            print(f"Codex usage cannot be read: no weekly rate_limits record in {sessions_dir()}", file=sys.stderr)
        sys.exit(BUDGET_EXIT_CODE)
    if flag(a, "json"):
        return emit("budget", budget=status)
    print(f"window: {status['window_used_percent']:g}% used of the {status['window_cap_percent']:g}% cap, "
          f"{status['window_remaining_percent']:g} left; resets {status['window_resets_at_local']}")
    print(f"today ({status['day']}): {status['today_used_percent']:g} of {status['daily_cap_percent']:g} points used, "
          f"{status['today_remaining_percent']:g} left")


def cmd_session_hint(a):
    account_allowlist.session_hint(ALLOWLIST_CATEGORY, SESSION_HINT, home=HOME)


def flag(a, name):
    """A switch of the parsed command line; anything but True (a missing attribute, a test double) is off."""
    return getattr(a, name, None) is True


def text_option(a, name):
    value = getattr(a, name, None)
    return value if isinstance(value, str) and value else None


OVER_CAP_NOTE = "ran over the script's budget caps with the owner's consent (--over-cap)"


def mark_over_cap(state):
    """Makes the over-cap run visible: a state key and one note (shown in every digest)."""
    state["over_cap"] = True
    notes = state.setdefault("notes", [])
    if not any(OVER_CAP_NOTE in n for n in notes):
        notes.append(f"{hhmm(now())} {OVER_CAP_NOTE}")


def create_job(a):
    """Everything `start` does before the supervisor is spawned: checks, job folder, state. Returns (job, dir, slug, cwd)."""
    account_allowlist.refuse_if_blocked(ALLOWLIST_CATEGORY, home=HOME)
    factory = flag(a, "factory")
    run_seconds = getattr(a, "run_seconds", None)
    if factory and not (isinstance(run_seconds, int) and not isinstance(run_seconds, bool) and run_seconds > 0):
        sys.exit("ERROR: --factory needs --run-seconds, the run time limit of the job")
    line = a.model
    if line == "astra" and not a.approved:
        sys.exit("REFUSED: astra needs the user's explicit consent (--approved)")
    if a.effort not in FREE_EFFORTS and line not in FREE_LINES and not a.approved:
        sys.exit(f"REFUSED: effort {a.effort} is above high and needs the user's consent (--approved)")
    slug, efforts = resolve_model(line)
    if a.effort not in efforts:
        sys.exit(f"ERROR: {slug} does not support effort {a.effort}; supported: {', '.join(efforts)}")
    prompt = take_prompt(a.prompt_file)
    cleanup_old_jobs()
    job = datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2)
    d = JOBS_DIR / job
    d.mkdir(parents=True)
    (d / "prompt.md").write_text(prompt.rstrip() + run_rules(windows=os.name == "nt"), encoding="utf-8")
    cwd = Path(a.cwd or os.getcwd()).resolve()
    state = {
        "job": job, "line": line, "slug": slug, "effort": a.effort, "read_only": a.read_only,
        "cwd": str(cwd), "status": "starting",
        "created": now(), "updated": now(), "restarts": 0, "notes": [],
    }
    # Only a job that asks for them carries these keys: the state of an interactive job is what it always was.
    if factory:
        state.update(factory=True, run_seconds=run_seconds)
    if flag(a, "over_cap"):
        mark_over_cap(state)
    if text_option(a, "tag"):
        state["tag"] = a.tag
    if text_option(a, "codex_path"):
        state["codex_path"] = a.codex_path
    write_json(d / "state.json", state)
    (d / "heartbeat").touch()
    return job, d, slug, cwd


def cmd_start(a):
    job, d, slug, cwd = create_job(a)
    spawn_supervisor(d)
    print(f"job {job} started: {slug} / {a.effort}, cwd {cwd}")
    # return at once: the job id reaches the worker's transcript only when this call ends, and the hub
    # reads it there to show the job live
    print(f"\n(still running; call: wait {job})")


def digest(d, st, events, final):
    lines = []
    elapsed = int((st.get("ended") or now()) - st.get("started", st["created"])) // 60
    cmds = sum(1 for e in events if e.get("type") == "item.completed"
               and (e.get("item") or {}).get("type") == "command_execution")
    last_ts = (d / "events.jsonl").stat().st_mtime if (d / "events.jsonl").exists() else st["created"]
    lines.append(f"codex job {st['job']} · {st['status']} · {st['slug']}/{st['effort']} · {elapsed} min"
                 f" · last activity {hhmm(last_ts)} · {cmds} commands since last check"
                 f" · restarts {st.get('restarts', 0)}")
    for n in st.get("notes", [])[-3:]:
        lines.append(f"note: {n}")
    msgs, reasoning, files, last_cmd = [], [], [], None
    for e in events:
        it = e.get("item") or {}
        kind = it.get("type")
        if e.get("type") == "item.started" and kind == "command_execution":
            last_cmd = it.get("command")
        if e.get("type") != "item.completed":
            continue
        if kind == "agent_message":
            msgs.append(it.get("text") or "")
        elif kind == "reasoning":
            reasoning.append(it.get("text") or "")
        elif kind == "file_change":
            for ch in it.get("changes") or []:
                p = ch.get("path") if isinstance(ch, dict) else None
                if p and p not in files:
                    files.append(p)
    if not final:
        for r in reasoning[-2:]:
            lines.append(f"thinking: {short(r, 250)}")
        for m in [m for m in msgs if not report_module.has_status_line(m)][-DIGEST_MESSAGES:]:
            lines.append(f"codex: {short(m)}")
        if last_cmd:
            lines.append(f"running: {short(last_cmd, 160)}")
    if files:
        lines.append("files touched: " + ", ".join(Path(f).name for f in files[:15]))
    if final:
        nested = nested_shell_commands(scan_events(d / "events.jsonl")[1])
        if nested:
            lines.append(f"warning: {len(nested)} command(s) passed a command string to a second shell; their output "
                         "may have lost quoting (backslashes, quotes) and be wrong: " +
                         "; ".join(short(c, 160) for c in nested[:NESTED_SHELL_MAX_LISTED]))
        garbled = mojibake_commands(scan_events(d / "events.jsonl")[1])
        if garbled:
            lines.append(f"warning: {len(garbled)} command(s) printed garbled text (U+FFFD or control characters): "
                         "the encoding was lost on the way and Codex's report on that output may be wrong: " +
                         "; ".join(short(c, 160) for c in garbled[:MOJIBAKE_MAX_LISTED]))
        last = d / "last.md"
        if st["status"] in REPORT_STATUSES and not st.get("error") and last.exists():
            lines.append("")
            lines.append(last.read_text(encoding="utf-8", errors="replace").strip())
            if st["status"] == "malformed":
                lines.append(f"report problem: {st.get('report_error')}")
        elif st["status"] == "limit":
            lines.append("usage limit (shared by all Codex models): resets at "
                         f"{st.get('limit_reset') or 'unknown'}; after the reset continue this job with reply: "
                         f"{st['job']}")
            if msgs:
                lines.append(f"last codex message: {short(msgs[-1], 800)}")
        else:
            lines.append(f"error: {st.get('error') or 'no final report'}")
            if msgs:
                lines.append(f"last codex message: {short(msgs[-1], 800)}")
    return "\n".join(lines)


class JobStateError(Exception):
    """A job's state cannot be read; the message is what the command reports (text mode prefixes it with "ERROR: ")."""


def unreadable_state(job):
    return JobStateError(f"state for job {job} is unreadable or missing")


def dead_supervisor_outcome(d, status):
    """What a job becomes when its supervisor is found dead: (status, None) when the last report is valid, else
    ("blocked", error)."""
    try:
        report_status, report_error = validate_report((d / "last.md").read_text(encoding="utf-8", errors="replace"))
    except OSError:
        report_status, report_error = None, "unreadable"
    if not report_error:
        return report_status, None
    return "blocked", ("supervisor did not start (see supervisor.log)" if status == "starting" else "supervisor process died")


def wait_job(job, interval):
    """Block like `wait` and return (dir, state, events since the previous wait, final). Raises JobStateError."""
    d = job_dir(job)
    deadline = now() + interval
    offset_path = d / "digest_offset"
    try:
        offset = int(offset_path.read_text())
    except (OSError, ValueError):
        offset = 0
    while True:
        st = read_json(d / "state.json")
        # a factory job's run limit is its heartbeat limit: nobody waiting on it may extend it
        if not (isinstance(st, dict) and st.get("factory") is True):
            (d / "heartbeat").touch()
        if not isinstance(st, dict):
            raise unreadable_state(job)
        status = st.get("status")
        stale_start = status == "starting" and now() - st["created"] > STARTING_STALE_SECONDS
        if status not in TERMINAL and (status != "starting" or stale_start) and not supervisor_alive(st):
            dead_pid = st.get("supervisor_pid")
            st = read_json(d / "state.json")
            if not isinstance(st, dict):
                raise unreadable_state(job)
            status = st.get("status")
            if (status not in TERMINAL and st.get("supervisor_pid") == dead_pid
                    and (status != "starting" or now() - st["created"] > STARTING_STALE_SECONDS)):
                new_status, error = dead_supervisor_outcome(d, status)
                if error is None:
                    st.update(status=new_status, error=None, report_error=None, ended=now())
                else:
                    st.update(status="blocked", error=error, ended=now())
                write_json(d / "state.json", st)
                status = st["status"]
        if status in TERMINAL or now() >= deadline:
            break
        time.sleep(POLL_SECONDS)
    end, events = scan_events(d / "events.jsonl", offset)
    offset_path.write_text(str(end))
    return d, st, events, st.get("status") in TERMINAL


def cmd_wait(a):
    try:
        d, st, events, final = wait_job(a.job, a.interval)
    except JobStateError as e:
        return print(f"ERROR: {e}")
    print(digest(d, st, events, final))
    print("" if final else f"\n(still running; call: wait {st['job']})")


def resume_job(a):
    """Everything `reply` does: write the reply, reset the state, spawn the supervisor. Returns the job's directory."""
    account_allowlist.refuse_if_blocked(ALLOWLIST_CATEGORY, home=HOME)
    d = job_dir(a.job)
    st = read_json(d / "state.json")
    if not isinstance(st, dict):
        sys.exit(f"ERROR: state for job {a.job} is unreadable or missing")
    if st.get("status") not in REPLY_STATUSES or not st.get("session_id"):
        sys.exit(f"ERROR: job {a.job} is {st.get('status')}; reply needs a finished job with a session")
    text = take_prompt(a.prompt_file).rstrip()
    (d / "reply.md").write_text(text + "\n\nKeep the same rules and finish with the same report format.",
                                encoding="utf-8")
    for name in ("cancel", "last.md"):
        (d / name).unlink(missing_ok=True)
    st.update(status="starting", created=now(), ended=None, error=None)
    if flag(a, "over_cap"):
        mark_over_cap(st)
    run_seconds = getattr(a, "run_seconds", None)
    if st.get("factory") is True and isinstance(run_seconds, int) and not isinstance(run_seconds, bool) and run_seconds > 0:
        st["run_seconds"] = run_seconds  # the reply is a new run: the factory gives it its own limit
    write_json(d / "state.json", st)
    (d / "heartbeat").touch()
    spawn_supervisor(d)
    return d


def cmd_reply(a):
    resume_job(a)
    print(f"job {a.job} resumed with the reply")
    cmd_wait(a)


def cancel_job(job):
    """Stop the job and return its state. Raises JobStateError when the state is unreadable or the supervisor survives."""
    d = job_dir(job)
    (d / "cancel").touch()
    deadline = now() + CANCEL_WAIT_SECONDS
    st = read_json(d / "state.json")
    while now() < deadline and isinstance(st, dict) and st.get("status") not in TERMINAL:
        time.sleep(1)
        st = read_json(d / "state.json")
    if not isinstance(st, dict):
        raise unreadable_state(job)
    if st.get("status") not in TERMINAL:
        killed_pid, killed_created = st.get("supervisor_pid"), st.get("supervisor_created")
        kill_supervisor(st)
        if identity_alive(killed_pid, killed_created):
            raise JobStateError(f"supervisor for job {job} is still running")
        st = read_json(d / "state.json")
        if not isinstance(st, dict):
            raise unreadable_state(job)
        if st.get("status") not in TERMINAL and st.get("supervisor_pid") == killed_pid:
            st.update(status="cancelled", ended=now())
            write_json(d / "state.json", st)
    return st


def cmd_cancel(a):
    try:
        st = cancel_job(a.job)
    except JobStateError as e:
        return print(f"ERROR: {e}")
    print(f"job {a.job}: {st.get('status')}")


def cmd_prompt_path(a):
    # the worker has no clock: a name it made up itself would clash between workers started together
    name = datetime.now().strftime("codex-prompt-%Y%m%d-%H%M%S-") + secrets.token_hex(4) + ".md"
    print(Path(a.cwd).resolve() / ".tmp" / name)


def cmd_list(a):
    if not JOBS_DIR.exists():
        return print("no jobs")
    for d in sorted(JOBS_DIR.iterdir())[-15:]:
        st = read_json(d / "state.json")
        if not isinstance(st, dict):
            print(f"{d.name}  unknown (state unreadable or missing)")
            continue
        print(f"{d.name}  {st.get('status')}  {st.get('slug')}/{st.get('effort')}  {st.get('cwd')}")


# ---------- JSON interface for the Agent Factory (JSON_INTERFACE_VERSION) ----------
#
# One JSON object per call on stdout: {"version", "ok": true, "command", ...} or, on a failure,
# {"version", "ok": false, "command", "error": {"code", "message"}} with exit code 1. A usage error of the command line
# itself (an unknown option) is argparse's text on stderr with exit code 2. `state` is the view of a job below.

LIMIT_RESET_FORMATS = ("%b %d, %Y %I:%M %p", "%B %d, %Y %I:%M %p")
LIMIT_RESET_CLOCK_FORMATS = ("%I:%M %p", "%H:%M")


def limit_reset_epoch(text, ref):
    """Seconds since the epoch of a reset time as Codex words it ("11:39 PM", "Nov 6th, 2026 8:00 AM", local time).
    A clock time without a date is the next such time after `ref`. None when the text is not one of these forms."""
    if not text:
        return None
    cleaned = re.sub(r"(\d)(?:st|nd|rd|th)\b", r"\1", text.strip(), flags=re.I)
    for fmt in LIMIT_RESET_FORMATS:
        try:
            return datetime.strptime(cleaned, fmt).timestamp()
        except ValueError:
            pass
    for fmt in LIMIT_RESET_CLOCK_FORMATS:
        try:
            parsed = datetime.strptime(cleaned, fmt)
        except ValueError:
            continue
        moment = datetime.fromtimestamp(ref).replace(hour=parsed.hour, minute=parsed.minute, second=0, microsecond=0)
        if moment.timestamp() <= ref:
            moment += timedelta(days=1)
        return moment.timestamp()
    return None


def job_state_view(d, st):
    """The machine-readable state of a job. `status` is what the job is now: a job whose supervisor is found dead is
    `lost`, and its status is what `wait` would make of it (a valid last report, else blocked); nothing is written."""
    recorded = st.get("status")
    status, error, report_error, lost = recorded, st.get("error"), st.get("report_error"), False
    starting_fresh = recorded == "starting" and now() - (st.get("created") or 0) <= STARTING_STALE_SECONDS
    if recorded not in TERMINAL and not starting_fresh and not supervisor_alive(st):
        status, error = dead_supervisor_outcome(d, recorded)
        report_error, lost = None, True
    reset = st.get("limit_reset")
    return {
        "job": st.get("job") or d.name, "status": status, "recorded_status": recorded, "terminal": status in TERMINAL,
        "lost": lost, "error": error, "report_error": report_error,
        "line": st.get("line"), "slug": st.get("slug"), "effort": st.get("effort"), "read_only": st.get("read_only"),
        "cwd": st.get("cwd"), "job_dir": str(d), "tag": st.get("tag"), "factory": st.get("factory") is True,
        "run_seconds": st.get("run_seconds"), "session_id": st.get("session_id"), "restarts": st.get("restarts", 0),
        "exit_code": st.get("exit_code"), "limit_reset": reset,
        "limit_reset_epoch": limit_reset_epoch(reset, st.get("ended") or now()) if status == "limit" else None,
        "created": st.get("created"), "started": st.get("started"), "ended": st.get("ended"), "updated": st.get("updated"),
        "supervisor": {"pid": st.get("supervisor_pid"), "created": st.get("supervisor_created"),
                       "alive": supervisor_alive(st)},
        "codex": {"pid": st.get("codex_pid"), "created": st.get("codex_created"),
                  "alive": identity_alive(st.get("codex_pid"), st.get("codex_created"))},
        "last_path": str(d / "last.md") if (d / "last.md").exists() else None,
        "events_path": str(d / "events.jsonl") if (d / "events.jsonl").exists() else None,
    }


def emit(command, **fields):
    print(json.dumps({"version": JSON_INTERFACE_VERSION, "ok": True, "command": command, **fields}, ensure_ascii=True))


def error_code(message):
    if message.startswith("REFUSED"):
        return "refused"
    if message.startswith("ERROR: no job"):
        return "no_job"
    if "is unreadable or missing" in message:
        return "state_unreadable"
    if "needs a finished job" in message:
        return "not_finished"
    if "still exiting" in message:
        return "busy"
    return "error"


def emit_error(command, message):
    text = message[len("ERROR: "):] if message.startswith("ERROR: ") else message
    print(json.dumps({"version": JSON_INTERFACE_VERSION, "ok": False, "command": command,
                      "error": {"code": error_code(message), "message": text}}, ensure_ascii=True))


def current_view(d):
    st = read_json(d / "state.json")
    if not isinstance(st, dict):
        raise unreadable_state(d.name)
    return job_state_view(d, st)


def json_start(a):
    job, d, slug, cwd = create_job(a)
    spawn_supervisor(d)
    emit("start", job=job, state=current_view(d))


def json_wait(a):
    d, st, events, final = wait_job(a.job, a.interval)
    emit(a.cmd, job=st["job"], state=job_state_view(d, st), digest=digest(d, st, events, final), final=final)


def json_reply(a):
    d = resume_job(a)
    emit("reply", job=a.job, state=current_view(d))


def json_cancel(a):
    cancel_job(a.job)
    view = current_view(job_dir(a.job))
    # the end is confirmed when the job is over and neither recorded process is still the one that was recorded
    emit("cancel", job=a.job, state=view,
         end_confirmed=view["terminal"] and not view["supervisor"]["alive"] and not view["codex"]["alive"])


def json_status(a):
    emit("status", job=a.job, state=current_view(job_dir(a.job)))


def json_list(a):
    jobs, unreadable = [], []
    if JOBS_DIR.exists():
        entries = sorted(p for p in JOBS_DIR.iterdir() if p.is_dir())
        if not flag(a, "active") and not text_option(a, "tag"):
            entries = entries[-(a.limit if isinstance(getattr(a, "limit", None), int) else 15):]
        for d in entries:
            st = read_json(d / "state.json")
            if st is UNREADABLE:
                unreadable.append(d.name)
            elif isinstance(st, dict):
                view = job_state_view(d, st)
                if text_option(a, "tag") and view["tag"] != a.tag:
                    continue
                if flag(a, "active") and view["terminal"]:
                    continue
                jobs.append(view)
    emit("list", jobs=jobs, unreadable=unreadable)


def json_cleanup(a):
    d = JOBS_DIR / a.job
    if not JOB_NAME.fullmatch(a.job) or not d.is_dir():
        return emit("cleanup", job=a.job, removed=False)
    st = read_json(d / "state.json")
    if st is UNREADABLE:
        raise unreadable_state(a.job)
    if isinstance(st, dict):
        view = job_state_view(d, st)
        if not view["terminal"]:
            sys.exit(f"ERROR: job {a.job} is {view['status']}; cleanup needs a finished job")
        if view["supervisor"]["alive"]:
            sys.exit(f"ERROR: job {a.job} has ended but its supervisor is still exiting; try again")
    shutil.rmtree(d)
    emit("cleanup", job=a.job, removed=True)


def jobs_dir_writable():
    target = JOBS_DIR
    while not target.exists() and target != target.parent:
        target = target.parent
    try:
        with tempfile.TemporaryFile(dir=target):
            return True
    except OSError:
        return False


def json_check(a):
    """Side-effect free facts about this machine for the factory's environment checks."""
    allowed, reason = account_allowlist.check(ALLOWLIST_CATEGORY, home=HOME)
    models, models_error = {}, None
    cache = read_json(MODELS_CACHE)
    if cache is UNREADABLE or not cache:
        models_error = f"cannot read {MODELS_CACHE}"
    else:
        for line in sorted(FLOORS):
            try:
                slug, efforts = resolve_model(line)
                models[line] = {"slug": slug, "efforts": efforts}
            except SystemExit as e:
                models[line] = None
                models_error = str(e.code)
    program = text_option(a, "codex_path")
    found = (program if program and Path(program).is_file() else None) if program else shutil.which("codex")
    emit("check", account={"allowed": allowed, "reason": reason}, models=models, models_error=models_error,
         codex_program=found, jobs_dir=str(JOBS_DIR), jobs_dir_writable=jobs_dir_writable(),
         identity_readable=process_created(os.getpid()) is not None, python=sys.version.split()[0])


JSON_HANDLERS = {"start": json_start, "wait": json_wait, "attach": json_wait, "reply": json_reply,
                 "cancel": json_cancel, "list": json_list, "status": json_status, "cleanup": json_cleanup,
                 "check": json_check, "budget": cmd_budget}
ALWAYS_JSON = ("status", "cleanup", "check")


def run_json(a):
    try:
        JSON_HANDLERS[a.cmd](a)
    except SystemExit as e:
        if not isinstance(e.code, str):
            raise
        emit_error(a.cmd, e.code)
        sys.exit(1)
    except JobStateError as e:
        emit_error(a.cmd, f"ERROR: {e}")
        sys.exit(1)
    except OSError as e:
        emit_error(a.cmd, f"ERROR: {e.__class__.__name__}: {e}")
        sys.exit(1)


def add_json_switch(parser):
    parser.add_argument("--json", action="store_true", help="print one JSON object (the factory's interface)")


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "_supervise":
        return Supervisor(sys.argv[2]).run()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("start")
    s.add_argument("--model", choices=sorted(FLOORS), default="terra")
    s.add_argument("--effort", choices=ALL_EFFORTS, default="medium")
    s.add_argument("--prompt-file", required=True)
    s.add_argument("--cwd")
    s.add_argument("--read-only", action="store_true")
    s.add_argument("--approved", action="store_true")
    s.add_argument("--over-cap", action="store_true", help="the owner allowed exceeding the daily and weekly caps")
    s.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
    s.add_argument("--factory", action="store_true",
                   help="the factory drives the job: no restarts, no follow-up turn, orphan limit = --run-seconds")
    s.add_argument("--run-seconds", type=int, help="run time limit of a factory job")
    s.add_argument("--tag", help="a label the factory finds the job by (its execution id)")
    s.add_argument("--codex-path", help="absolute path of the codex program to run")
    add_json_switch(s)
    for name in ("wait", "attach"):
        w = sub.add_parser(name)
        w.add_argument("job")
        w.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
        add_json_switch(w)
    r = sub.add_parser("reply")
    r.add_argument("job")
    r.add_argument("--prompt-file", required=True)
    r.add_argument("--over-cap", action="store_true", help="the owner allowed exceeding the daily and weekly caps")
    r.add_argument("--interval", type=int, default=DEFAULT_INTERVAL)
    r.add_argument("--run-seconds", type=int, help="run time limit of the resumed turn of a factory job")
    add_json_switch(r)
    c = sub.add_parser("cancel")
    c.add_argument("job")
    add_json_switch(c)
    ls = sub.add_parser("list")
    ls.add_argument("--active", action="store_true", help="(--json) every job that has not ended")
    ls.add_argument("--tag", help="(--json) the jobs with this tag")
    ls.add_argument("--limit", type=int, default=15, help="(--json) the newest N jobs")
    add_json_switch(ls)
    st = sub.add_parser("status", help="state of a job as JSON; changes nothing, feeds no heartbeat")
    st.add_argument("job")
    cl = sub.add_parser("cleanup", help="remove the folder of a finished job; prints JSON")
    cl.add_argument("job")
    ck = sub.add_parser("check", help="facts about this machine as JSON")
    ck.add_argument("--codex-path")
    pp = sub.add_parser("prompt-path")
    pp.add_argument("--cwd", required=True)
    sub.add_parser("session-hint")
    bd = sub.add_parser("budget", help="Codex usage: weekly window and today against the owner's caps")
    bd.add_argument("--refresh", action="store_true",
                    help="make one minimal real Codex call so Codex writes a fresh usage record, then print the budget "
                         "(refused within 10 minutes of the previous refresh)")
    bd.add_argument("--codex-path", help="absolute path of the codex program to run")
    add_json_switch(bd)
    a = p.parse_args()
    if a.cmd in ("start", "reply"):
        enforce_budget(a)
    if a.cmd in ALWAYS_JSON or flag(a, "json"):
        return run_json(a)
    handlers = {"start": cmd_start, "wait": cmd_wait, "attach": cmd_wait, "reply": cmd_reply,
                "cancel": cmd_cancel, "list": cmd_list, "prompt-path": cmd_prompt_path,
                "session-hint": cmd_session_hint, "budget": cmd_budget}
    handlers[a.cmd](a)


if __name__ == "__main__":
    if os.name == "nt":
        sys.stdout.reconfigure(encoding="utf-8")
    main()
