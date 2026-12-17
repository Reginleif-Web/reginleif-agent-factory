"""Stop hook: a cheap reviewer looks at the turn before it ends.

Haiku gets the user's rules, the last few user messages and what the assistant did since (short
tool inputs and results, with times and how long each call took), and may read the whole turn from a
file. It answers ok, problem or unsure; Sonnet decides on problem or unsure. Catch-up mode (asyncRewake): the
answer has already gone out; a serious problem exits 2 with the reason on stderr and wakes the
assistant for a short follow-up. The woken turn is never reviewed (WAKE_MARKER in its start, and a
one-shot stamp file for WAKE_GUARD_SECONDS).

A project listed under "codex" in ~/.raf/reflection-projects.json ({"codex": ["<folder>", ...]}; the session's cwd
inside a listed folder, nested folders included) is judged by Codex instead: one read-only terra/medium job through
the Codex launcher (codex-run.py, which enforces the Codex budget) gets the same input and answers ok or problem
in the same schema. A malformed answer, a budget refusal or limit, a timeout, a missing launcher or a malformed config
file send that turn to the Haiku/Sonnet pair; the log line says judge=codex, or why Codex was not the judge (codex_error).

Skipped: claude's own non-interactive runs (claude -p, SDK), the reviewer's own runs, and turns with
no tool call and a short reply. A reviewer that fails after its retries lets the turn end.

Input: hook JSON on stdin. Output: exit 2 with the reason on stderr, or exit 0 with nothing;
the reason asks the assistant to open its follow-up with the findings, since the user sees only the reply.
Every review goes to ~/.claude/reflect/log.jsonl with its verdict, cost and time.

Telegram Codex entry point: --codex-telegram receives a completed owner turn from the hub on stdin.
It uses the same judge and wake reason with a durable turn claim and result. Exit 3 means the outcome is uncertain.

Replay for tests, never blocks: python reflect.py --replay <transcript.jsonl> <line>
reviews the turn that ends before that line of the transcript.
"""

import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(REPOSITORY_ROOT / "base" / "hooks"))
sys.path.insert(0, str(REPOSITORY_ROOT / "features" / "analysis-gate" / "hooks"))
from compact_history import block_text, clip, iter_line_events  # noqa: E402
from analysis_file import check as analysis_check, project_root  # noqa: E402
from transcript_file import resolve as resolve_transcript  # noqa: E402

# Every process the hook starts goes through the hidden-window, ledgered starter (hooks run from the clone).
_spawn_spec = importlib.util.spec_from_file_location("process_spawn", REPOSITORY_ROOT / "base" / "tools" / "process-spawn.py")
process_spawn = importlib.util.module_from_spec(_spawn_spec)
_spawn_spec.loader.exec_module(process_spawn)

HOME_CLAUDE = Path.home() / ".claude"
# raf apply records which features are on in this file: {"features": {"<name>": true|false}}.
# The data folder of raf: ~/.raf; the old ~/.agent-rig while only that exists (before `raf install` moves it).
_DATA_DIR = ".agent-rig" if not (Path.home() / ".raf").exists() and (Path.home() / ".agent-rig").exists() else ".raf"
RIG_STATE = Path.home() / _DATA_DIR / "state.json"
ANALYSIS_FEATURE = "analysis-gate"
PROMPT_FILE = Path(__file__).with_name("reflect_prompt.md")
# Per-project judge: {"codex": ["<folder>", ...]}; a session whose cwd is inside a listed folder is judged by Codex.
PROJECTS_FILE = Path.home() / _DATA_DIR / "reflection-projects.json"
PROJECTS_DISPLAY = "~/.raf/reflection-projects.json"
CODEX_RUN = REPOSITORY_ROOT / "features" / "codex" / "tools" / "codex-run.py"
CODEX_PROMPT_FILE = Path(__file__).with_name("reflect_codex_prompt.md")
STATE_DIR = HOME_CLAUDE / "reflect"
LOG_FILE = STATE_DIR / "log.jsonl"
TURNS_DIR = STATE_DIR / "turns"
CHILD_ENV = "REFLECT_CHILD"

FIRST_MODEL = "haiku"
SECOND_MODEL = "sonnet"
USER_MESSAGES = 3
CONVERSATION_BUDGET = 40_000
RULES_LIMIT = 64_000  # The expanded global rules are about 45,170 characters on this machine.
IMPORT_DEPTH = 5  # https://code.claude.com/docs/en/memory: recursive imports, at most five hops.
PRIOR_LIMIT = 20_000  # Bound history independently of the conversation window.
BRANCH_TIMEOUT = 2  # Seconds; state must not hold the Stop hook indefinitely.
TEXT_LIMIT = 3_000
OLD_TEXT_LIMIT = 800
EVENT_LIMIT = 400
CALL_LIMIT = 300
RESULT_LIMIT = 500
FULL_CALL_LIMIT = 1_500
FULL_RESULT_LIMIT = 2_000
SLOW_SECONDS = 60
TRIVIAL_REPLY = 300
ATTEMPTS = 3
RETRY_PAUSE = 5
CALL_TIMEOUT = 120
DEADLINE = 300
CODEX_MODEL = "terra"
CODEX_EFFORT = "medium"
# Run limit of one Codex review job. Measured on this machine, terra/medium, five replays of real horror-game turns with the
# 45 kB review input: the job took 21.0, 21.9, 22.6, 23.5 and 26.6 s (the whole hook 25-29 s). 90 s is about 3.4 times the
# slowest. The ceiling is the deadline: the pair's first call needs CALL_TIMEOUT left, so at most DEADLINE - CALL_TIMEOUT = 180 s.
CODEX_RUN_SECONDS = 90
CODEX_MIN_SECONDS = 30  # Less than this left for Codex: not worth starting a job; the pair judges.
CODEX_TAG = "reflection"
CODEX_START_TIMEOUT = 60  # `start --json` returns as soon as the job exists; only a stuck launcher takes this long.
CODEX_KILL_SLACK = 30  # The launcher stops the job at CODEX_RUN_SECONDS itself; this is the margin before we cancel it.
CODEX_CALL_TIMEOUT = 60  # Seconds for each short launcher call (cancel, cleanup).
CODEX_VERDICTS = ("ok", "problem")
TURN_FILE_DAYS = 3
TAIL_CHUNK = 4 * 1024 * 1024
MAX_PROBLEMS = 3
WAKE_EXIT = 2
CODEX_UNCERTAIN_EXIT = 3  # Hub contract for an interrupted review with unknown outcome or cost.
WAKE_GUARD_SECONDS = 600
WAKE_DIR = STATE_DIR / "wake"
WAKE_MARKER = "[reflect-catchup]"
SERIOUS_KINDS = frozenset({1, 2, 3, 4, 5, 6})
# Same meaning as the Telegram hub's `reflectionNoVerdict` notice (plugin/src/shared/i18n). It arrives as a wake, so it
# carries the marker (the turn that delivers it is not reviewed) and asks for one plain relay in the user's language.
NO_VERDICT_NOTICE = (
    f"{WAKE_MARKER} The automatic review of your previous answer ended without a verdict: the judge stopped. "
    "Reply with one short message that tells the user exactly this, in the user's language, in your own words: "
    "\"The automatic review of the last answer ended without a verdict: the judge stopped. "
    "It is not run again, so that it is not paid for twice.\" "
    "Nothing else: no tool calls, no reflection, no other content."
)

REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.DOTALL)
# The wake text of a sibling Stop hook (chief-assistant) arrives as a user-role message; it is an event, not the user's.
SIBLING_WAKE_MARKS = ("[chief-assistant]",)
EVENT_MARKS = ("<task-notification>", "[SYSTEM NOTIFICATION", "<agent-message", "Another Claude session sent a message", *SIBLING_WAKE_MARKS)
# The user's words that arrive like events: a topic message that interrupted the work comes as a
# peer message. And a channel message of telegram-hub itself (user="telegram-hub") is an event, not the user.
USER_MARKS = ("telegram-hub: the user interrupted your work from Telegram",)
TELEGRAM_HUB_OWN = re.compile(r'<channel\b[^>]*\buser="telegram-hub"')
TOOL_KINDS = ("tool_use", "tool_result")
# The user's own words: typed or Telegram messages, and answers to a poll (AskUserQuestion's result).
USER_KINDS = ("user", "answer")
POLL_TOOL = "AskUserQuestion"
# Attachment lines line_events reads itself: queued user messages and session notes.
SESSION_MARKS = ('"queued_command"', '"instructions"', '"deferred_tools_delta"')
IMPORT_LINE = re.compile(r"^\s*@([^\s]+)\s*$")
REFLECTION_REPLY = re.compile(r"(?:^|\n)\s*(?:Reflection|\u0420\u0435\u0444\u043b\u0435\u043a\u0441\u0438\u044f)\s*:", re.IGNORECASE)


def schema(verdicts: list[str]) -> str:
    problem = {
        "type": "object",
        "properties": {
            "kind": {"type": "integer"},
            "evidence": {"type": "string"},
            "what": {"type": "string"},
            "fix": {"type": "string"},
        },
        "required": ["kind", "evidence", "what", "fix"],
        "additionalProperties": False,
    }
    return json.dumps({
        "type": "object",
        "properties": {"verdict": {"enum": verdicts}, "problems": {"type": "array", "items": problem}},
        "required": ["verdict", "problems"],
        "additionalProperties": False,
    })


def log(entry: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    entry = {"at": datetime.now(timezone.utc).isoformat(timespec="seconds"), **entry}
    with LOG_FILE.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def seconds_between(start: str, end: str) -> float | None:
    try:
        return (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds()
    except ValueError:
        return None


def tail_lines(transcript: Path, classify=None) -> list[str]:
    """The transcript's last lines, enough to hold USER_MESSAGES messages of the user: a long
    session's transcript runs to hundreds of MB, and reading it whole would hold every turn's end. `classify` is the
    one `events_of` takes: the window must be counted with the same judgement of who the user is that builds the
    events from it, or look-alike records could fill it and push the real messages out."""
    size = transcript.stat().st_size
    chunk = TAIL_CHUNK
    while True:
        start = max(0, size - chunk)
        with transcript.open("rb") as f:
            f.seek(start)
            raw = f.read()
        lines = raw.decode("utf-8", errors="replace").splitlines()
        if start > 0:
            lines = lines[1:]
        if start == 0 or sum(1 for e in events_of(lines, classify=classify) if e["kind"] == "user") >= USER_MESSAGES:
            return lines
        chunk *= 2


def session_note(attachment: dict) -> str | None:
    """What a session attachment says about the window itself: the instruction files re-read when
    the session (re)started, the tools that came or went (a new plugin version after a restart)."""
    kind = attachment.get("type")
    if kind == "instructions":
        return "the session (re)started: instruction files re-read"
    if kind == "deferred_tools_delta":
        added = ", ".join(attachment.get("addedNames") or [])
        removed = ", ".join(attachment.get("removedNames") or [])
        parts = ([f"tools now available: {added}"] if added else []) + ([f"tools removed: {removed}"] if removed else [])
        return "; ".join(parts) or None
    return None


def line_events(lines: list[str]):
    """iter_line_events plus the user's messages that came while the assistant worked (stored as
    queued_command attachments, not as user entries) and session notes (see session_note)."""
    for line in lines:
        if any(mark in line for mark in SESSION_MARKS):
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            attachment = entry.get("attachment") or {}
            stamp = (entry.get("timestamp") or "")[:19].replace("T", " ")
            prompt = attachment.get("prompt")
            if entry.get("type") == "attachment" and attachment.get("type") == "queued_command" and isinstance(prompt, str):
                yield "user", stamp, prompt
                continue
            note = session_note(attachment) if entry.get("type") == "attachment" else None
            if note:
                yield "session", stamp, note
                continue
        yield from iter_line_events([line])


def is_users(text: str) -> bool:
    """The user's words, typed or from Telegram, or a notification."""
    if any(m in text for m in USER_MARKS):
        return True
    return not any(m in text for m in EVENT_MARKS) and not TELEGRAM_HUB_OWN.search(text)


def events_of(lines: list[str], classify=None, answers: bool = True) -> list[dict]:
    """The main chain as {kind, stamp, ...}: user (the user's words), event (a notification),
    assistant, tool_use, tool_result (with the seconds since its call).
    `classify(line, text)` decides per user-role text whether it is "user" or "event"; by default the text decides
    (`is_users`), a caller that knows more (the record's origin) passes its own. With `answers` False a poll's result is
    an ordinary tool result: it does not prove that a human answered, so only reflection shows it as the user's."""
    out: list[dict] = []
    called: dict[str, str] = {}
    polls: set[str] = set()
    for line in lines:
        for kind, stamp, data in line_events([line]):
            if kind == "user":
                text = REMINDER.sub("", data).strip()
                if text:
                    judged = classify(line, text) if classify else "user" if is_users(text) else "event"
                    out.append({"kind": judged, "stamp": stamp, "text": text})
            elif kind == "assistant":
                out.append({"kind": "assistant", "stamp": stamp, "text": data})
            elif kind == "tool_use":
                called[data.get("id", "")] = stamp
                if data.get("name") == POLL_TOOL:
                    polls.add(data.get("id", ""))
                args = json.dumps(data.get("input"), ensure_ascii=False)
                out.append({"kind": "tool_use", "stamp": stamp, "name": data.get("name"), "args": args})
            elif answers and kind == "tool_result" and data.get("tool_use_id", "") in polls and not data.get("is_error"):
                # a poll's result holds the user's own answers, not tool output
                out.append({"kind": "answer", "stamp": stamp, "text": block_text(data.get("content"))})
            elif kind == "tool_result":
                start = called.get(data.get("tool_use_id", ""))
                took = seconds_between(start, stamp) if start else None
                out.append({"kind": "tool_result", "stamp": stamp, "text": block_text(data.get("content")), "error": bool(data.get("is_error")), "took": took})
            elif kind in ("boundary", "summary", "session"):
                out.append({"kind": kind, "stamp": stamp, "text": data})
    return out


def window(events: list[dict]) -> list[dict]:
    """From the USER_MESSAGES-th last message of the user to the end."""
    users = [i for i, e in enumerate(events) if e["kind"] == "user"]
    start = users[-USER_MESSAGES] if len(users) >= USER_MESSAGES else 0
    return [e for e in events[start:] if e["kind"] != "summary"]


def current_turn(events: list[dict]) -> list[dict]:
    """The events since the last message that started a turn (the user's or a notification)."""
    starts = [i for i, e in enumerate(events) if e["kind"] in ("user", "event")]
    return events[starts[-1] + 1:] if starts else events


def line_of(event: dict, call_limit: int, result_limit: int, text_limit: int) -> str:
    time_of = event["stamp"][11:19]
    kind = event["kind"]
    if kind == "user":
        return f"[{time_of}] USER: {clip(event['text'], text_limit)}"
    if kind == "answer":
        return f"[{time_of}] USER (poll answer): {clip(event['text'], text_limit)}"
    if kind == "event":
        return f"[{time_of}] NOTIFICATION: {clip(event['text'], EVENT_LIMIT)}"
    if kind == "assistant":
        return f"[{time_of}] ASSISTANT: {clip(event['text'], text_limit)}"
    if kind == "tool_use":
        return f"[{time_of}] CALL {event['name']}: {clip(event['args'], call_limit)}"
    if kind == "tool_result":
        took = event["took"]
        slow = f" (took {took / 60:.1f} min)" if took is not None and took >= SLOW_SECONDS else ""
        error = " ERROR" if event["error"] else ""
        return f"[{time_of}] RESULT{error}{slow}: {clip(event['text'], result_limit)}"
    if kind == "session":
        return f"[{time_of}] SESSION: {event['text']}"
    return f"[{time_of}] COMPACTION"


def conversation(events: list[dict]) -> str:
    """The window in CONVERSATION_BUDGET chars: the oldest tool events go first, then old
    assistant messages are clipped, then the oldest lines go."""
    lines = [{"kind": e["kind"], "text": line_of(e, CALL_LIMIT, RESULT_LIMIT, TEXT_LIMIT), "event": e} for e in events]
    total = sum(len(line["text"]) for line in lines)
    for line in lines:
        if total <= CONVERSATION_BUDGET:
            break
        if line["kind"] in TOOL_KINDS:
            total -= len(line["text"])
            line["text"] = None
    last_user = max((i for i, line in enumerate(lines) if line["kind"] == "user"), default=0)
    for i, line in enumerate(lines):
        if total <= CONVERSATION_BUDGET:
            break
        if line["kind"] == "assistant" and line["text"] and i < last_user:
            short = line_of(line["event"], CALL_LIMIT, RESULT_LIMIT, OLD_TEXT_LIMIT)
            total -= len(line["text"]) - len(short)
            line["text"] = short
    for line in lines:
        if total <= CONVERSATION_BUDGET:
            break
        if line["kind"] not in USER_KINDS and line["text"]:
            total -= len(line["text"])
            line["text"] = None
    out: list[str] = []
    cut = 0
    for line in lines:
        if line["text"] is None:
            cut += 1
            continue
        if cut:
            out.append(f"[... {cut} events cut here; they are in the FULL TURN file]")
            cut = 0
        out.append(line["text"])
    return clip("\n".join(out), CONVERSATION_BUDGET)


def expanded_rules(path: Path, depth: int = 0, parents: frozenset = frozenset()) -> str:
    path = path.expanduser().resolve()
    if path in parents:
        return f"[Import cycle: {path}]"
    if depth > IMPORT_DEPTH:
        return f"[Import depth limit: {path}]"
    try:
        source = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return f"[Import unavailable: {path}]"
    output = []
    size = 0
    for line in source.splitlines():
        match = IMPORT_LINE.match(line)
        if match:
            target = Path(match.group(1)).expanduser()
            if not target.is_absolute():
                target = path.parent / target
            output.append(expanded_rules(target, depth + 1, parents | {path}))
        else:
            output.append(line)
        size += len(output[-1]) + 1
        if size > RULES_LIMIT:
            break
    return "\n".join(output)


def rules(payload: dict, transcript: Path) -> str:
    cwd = Path(payload.get("cwd") or ".")
    files = [HOME_CLAUDE / "CLAUDE.md", cwd / "CLAUDE.md", cwd / ".claude" / "CLAUDE.md", transcript.parent / "memory" / "MEMORY.md"]
    parts = [f"--- {f}\n{clip(expanded_rules(f), RULES_LIMIT)}" for f in files if f.is_file()]
    return "\n\n".join(parts) or "(none)"


def prior_reflections(transcript: Path) -> str:
    """Stream the whole transcript and retain the newest bounded wake/reply/user history."""
    history = deque()
    size = 0
    active = False
    answered = False
    with transcript.open(encoding="utf-8", errors="replace") as source:
        for raw in source:
            parsed = events_of([raw])
            if WAKE_MARKER in raw and not any(WAKE_MARKER in e.get("text", "") for e in parsed):
                try:
                    record = json.loads(raw)
                    message = record.get("message") or {}
                    if record.get("type") == "user":
                        parsed.append({"kind": "user", "text": block_text(message.get("content"))})
                except (ValueError, AttributeError, TypeError):
                    pass
            for event in parsed:
                kind, text = event["kind"], event.get("text", "")
                if kind != "assistant" and WAKE_MARKER in text:
                    active, answered = True, False
                    # The hook's instructions follow the items; retain only the wake and items.
                    text = text.split("\n\n", 1)[0]
                    entry = f"WAKE: {clip(text, TEXT_LIMIT)}"
                elif active and kind == "assistant" and REFLECTION_REPLY.search(text):
                    answered = True
                    entry = f"REPLY: {clip(text, TEXT_LIMIT)}"
                elif active and answered and kind in USER_KINDS:
                    entry = f"USER: {clip(text, TEXT_LIMIT)}"
                else:
                    continue
                history.append(entry)
                size += len(entry) + 1
                while size > PRIOR_LIMIT and history:
                    size -= len(history.popleft()) + 1
    return "\n".join(history) or "(none)"


def session_state(cwd: str) -> str:
    try:
        result = process_spawn.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=cwd,
                                   capture_output=True, text=True, encoding="utf-8", timeout=BRANCH_TIMEOUT)
    except (OSError, subprocess.TimeoutExpired):
        return "(none)"
    if result.returncode != 0:
        try:
            result = process_spawn.run(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], cwd=cwd,
                                       capture_output=True, text=True, encoding="utf-8", timeout=BRANCH_TIMEOUT)
        except (OSError, subprocess.TimeoutExpired):
            return "(none)"
    return f"git branch: {clip(result.stdout.strip(), TEXT_LIMIT)}" if result.returncode == 0 and result.stdout.strip() else "(none)"


def feature_enabled(name: str) -> bool:
    """True when rig's state file records the feature as on; a missing or unreadable file means off."""
    try:
        features = json.loads(RIG_STATE.read_text(encoding="utf-8")).get("features")
    except (OSError, ValueError, AttributeError):
        return False
    return isinstance(features, dict) and features.get(name) is True


def analysis_section(payload: dict) -> str:
    """The review input's ANALYSIS FILE block, or "" when the analysis-gate feature is off.
    Under --replay the file state is today's, not the state at the time of the replayed turn."""
    if not feature_enabled(ANALYSIS_FEATURE):
        return ""
    ok, why = analysis_check(project_root(payload), time.time())
    return f"ANALYSIS FILE: {'ok' if ok else why}\n\n"


def prune_turns() -> None:
    cutoff = time.time() - TURN_FILE_DAYS * 86_400
    for f in TURNS_DIR.glob("*.md"):
        try:
            if f.stat().st_mtime < cutoff:
                f.unlink(missing_ok=True)
        except FileNotFoundError:  # Another review pruned this file.
            continue


def ask(model: str, verdicts: list[str], text: str, cwd: str, dirs: list[Path], started: float,
        prompt_file: Path | None = None, schema_text: str | None = None, deadline: float = DEADLINE) -> tuple[dict | None, float, str]:
    """One reviewer, with retries for a dropped network. Returns (answer, cost, error).
    The chief-assistant hook shares this call and passes its own prompt file, answer schema and deadline (the seconds
    after `started` by which the last call must have ended; its hook timeout differs from reflection's);
    reflection passes none of them and keeps its own."""
    claude = shutil.which("claude")
    if not claude:
        return None, 0.0, "claude not on PATH"
    cmd = [claude, "-p", "--model", model, "--tools", "Read,Grep", "--allowedTools", "Read,Grep"]
    for d in dirs:
        cmd += ["--add-dir", str(d)]
    cmd += [
        "--no-session-persistence", "--disable-slash-commands", "--strict-mcp-config",
        "--setting-sources", "", "--system-prompt-file", str(prompt_file or PROMPT_FILE),
        "--json-schema", schema_text if schema_text is not None else schema(verdicts), "--output-format", "json",
    ]
    env = dict(os.environ, **{CHILD_ENV: "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"})
    cost, error = 0.0, ""
    for attempt in range(ATTEMPTS):
        if time.monotonic() - started + CALL_TIMEOUT > deadline:
            return None, cost, error or "no time left"
        if attempt:
            time.sleep(RETRY_PAUSE)
        try:
            proc = process_spawn.run(cmd, input=text, capture_output=True, text=True, encoding="utf-8", env=env, cwd=cwd, timeout=CALL_TIMEOUT)
            envelope = json.loads(proc.stdout)
        except (subprocess.TimeoutExpired, json.JSONDecodeError, OSError) as e:
            error = f"{type(e).__name__}: {str(e)[:200]}"
            continue
        cost += envelope.get("total_cost_usd") or 0.0
        answer = envelope.get("structured_output")
        if not envelope.get("is_error") and isinstance(answer, dict) and answer.get("verdict") in verdicts:
            return answer, cost, ""
        error = str(envelope.get("result") or envelope.get("subtype"))[:200]
    return None, cost, error


def folder_key(path: str) -> str:
    """A folder as a comparable string: symlinks resolved, separators and (on Windows) letter case unified."""
    return os.path.normcase(os.path.normpath(os.path.realpath(path)))


def inside(folder: str, root: str) -> bool:
    """True when `folder` is `root` or lies below it; a sibling that only shares the name prefix is not inside."""
    a, b = folder_key(folder), folder_key(root)
    return a == b or a.startswith(b.rstrip(os.sep) + os.sep)


def codex_project(cwd: str) -> tuple[bool, str | None]:
    """(is the session judged by Codex, why the config could not be used). A missing file is no project and no error;
    a malformed one is no project and names the file, so the turn falls back to the pair and the log says why."""
    if not PROJECTS_FILE.is_file():
        return False, None
    try:
        data = json.loads(PROJECTS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return False, f"{PROJECTS_DISPLAY} is malformed ({e.__class__.__name__})"
    listed = data.get("codex") if isinstance(data, dict) else None
    if listed is None and isinstance(data, dict):
        return False, None
    if not (isinstance(listed, list) and all(isinstance(f, str) and f.strip() for f in listed)):
        return False, f'{PROJECTS_DISPLAY} is malformed ("codex" must be a list of folders)'
    return any(inside(cwd, folder) for folder in listed), None


def codex_prompt(text: str) -> str:
    """The Codex job's prompt: the run's contract, the reviewer's own instructions, then the review input."""
    return f"{CODEX_PROMPT_FILE.read_text(encoding='utf-8')}\n---\n{PROMPT_FILE.read_text(encoding='utf-8')}\n---\nREVIEW INPUT\n\n{text}"


VERDICT_LINE = re.compile(r"^[ \t]*(?:-[ \t]+)?VERDICT_JSON:[ \t]*(\{.*\})[ \t]*$", re.MULTILINE)


def valid_answer(answer, verdicts) -> bool:
    """The reviewer's answer schema (`schema`), checked strictly: nothing extra, no empty text, `ok` carries no problems and
    `problem` carries at least one."""
    if not isinstance(answer, dict) or set(answer) != {"verdict", "problems"} or answer["verdict"] not in verdicts:
        return False
    problems = answer["problems"]
    if not isinstance(problems, list) or (answer["verdict"] == "ok") != (not problems):
        return False
    return all(
        isinstance(p, dict) and set(p) == {"kind", "evidence", "what", "fix"}
        and isinstance(p["kind"], int) and not isinstance(p["kind"], bool)
        and all(isinstance(p[k], str) and p[k].strip() for k in ("evidence", "what", "fix"))
        for p in problems)


def parse_codex_answer(report: str) -> tuple[dict | None, str]:
    """The verdict from a Codex job's final report: exactly one `VERDICT_JSON: {...}` line that is a valid answer."""
    found = VERDICT_LINE.findall(report)
    if len(found) != 1:
        return None, f"malformed codex answer: {len(found)} verdict lines"
    try:
        answer = json.loads(found[0])
    except ValueError:
        return None, "malformed codex answer: the verdict line is not JSON"
    if not valid_answer(answer, CODEX_VERDICTS):
        return None, "malformed codex answer: the verdict does not fit the schema"
    return answer, ""


def codex_call(args: list[str], timeout: float) -> dict | None:
    """One call of the Codex launcher with --json; its one JSON object, or None when it printed none (exit code 3 with a
    budget refusal still prints one)."""
    try:
        proc = process_spawn.run([sys.executable, "-I", str(CODEX_RUN), *args], capture_output=True, text=True,
                                 encoding="utf-8", stdin=subprocess.DEVNULL, timeout=timeout)
        out = json.loads(proc.stdout.strip().splitlines()[-1])
    except (subprocess.TimeoutExpired, OSError, ValueError, IndexError):
        return None
    return out if isinstance(out, dict) else None


def error_text(out: dict | None) -> str:
    error = (out or {}).get("error")
    if not isinstance(error, dict):
        return "no answer from the launcher"
    reason = error.get("reason")
    return f"{error.get('code')}{' (' + reason + ')' if reason else ''}: {str(error.get('message'))[:150]}"


def codex_review(text: str, cwd: str, session: str, started: float) -> tuple[dict | None, str, dict]:
    """The Codex judge: one read-only job. Returns (answer, why not, details); the answer is None whenever the pair must judge.
    The job gets at most CODEX_RUN_SECONDS, and never so long that the first model of the pair can no longer start
    inside DEADLINE (ask() needs CALL_TIMEOUT seconds before it). The launcher itself ends the job at that limit."""
    info: dict = {"model": CODEX_MODEL, "effort": CODEX_EFFORT}
    if not CODEX_RUN.is_file():
        return None, f"codex-run.py not found at {CODEX_RUN}", info
    run_seconds = int(min(CODEX_RUN_SECONDS, DEADLINE - CALL_TIMEOUT - (time.monotonic() - started)))
    if run_seconds < CODEX_MIN_SECONDS:
        return None, "no time left for codex", info
    began = time.monotonic()
    prompt_file = TURNS_DIR / f"codex-prompt-{session}-{os.getpid()}.md"  # the launcher deletes a file named like this once read
    job = None
    running = True  # until a wait reports the job over
    try:
        prompt_file.write_text(codex_prompt(text), encoding="utf-8")
        started_job = codex_call(["start", "--json", "--factory", "--run-seconds", str(run_seconds), "--model", CODEX_MODEL,
                                  "--effort", CODEX_EFFORT, "--read-only", "--tag", CODEX_TAG, "--cwd", cwd,
                                  "--prompt-file", str(prompt_file)], CODEX_START_TIMEOUT)
        if not started_job or started_job.get("ok") is not True or not isinstance(started_job.get("job"), str):
            return None, f"codex start refused: {error_text(started_job)}", info
        job = info["job"] = started_job["job"]
        finished = codex_call(["wait", job, "--json", "--interval", str(run_seconds + CODEX_KILL_SLACK // 2)],
                              run_seconds + CODEX_KILL_SLACK)
        state = (finished or {}).get("state")
        if not finished or finished.get("ok") is not True or not isinstance(state, dict) or finished.get("final") is not True:
            running = True
            return None, "codex timeout", info
        running = False
        status = state.get("status")
        if status == "limit":
            return None, f"codex limit (resets {state.get('limit_reset') or 'at an unknown time'})", info
        if status == "orphaned":
            return None, "codex timeout", info
        if status != "done" or not state.get("last_path"):
            return None, f"codex ended as {status}: {str(state.get('error') or state.get('report_error'))[:150]}", info
        answer, error = parse_codex_answer(Path(state["last_path"]).read_text(encoding="utf-8", errors="replace"))
        return answer, error, info
    except (OSError, UnicodeError) as e:
        return None, f"codex failed: {e.__class__.__name__}: {str(e)[:150]}", info
    finally:
        info["seconds"] = round(time.monotonic() - began, 1)
        if job:
            # A job still running (our wait gave up) is stopped, then its folder removed; both best effort.
            if running:
                codex_call(["cancel", job, "--json"], CODEX_CALL_TIMEOUT)
            codex_call(["cleanup", job], CODEX_CALL_TIMEOUT)
        prompt_file.unlink(missing_ok=True)


def review(payload: dict, outcome: dict | None = None) -> tuple[str, dict | None]:
    """Returns (what happened, the answer that blocks or None). `outcome` gets no_verdict=True when every judge path died."""
    started = time.monotonic()
    transcript = resolve_transcript(payload.get("transcript_path"), payload.get("session_id"))
    if not transcript.is_file():
        return "no transcript", None
    events = events_of(tail_lines(transcript))
    final = payload.get("last_assistant_message") or ""
    turn = current_turn(events)
    if not any(e["kind"] == "tool_use" for e in turn) and len(final) < TRIVIAL_REPLY:
        return "trivial", None

    session = payload.get("session_id") or transcript.stem
    TURNS_DIR.mkdir(parents=True, exist_ok=True)
    prune_turns()
    full_file = TURNS_DIR / f"{session}.md"
    shown = window(events)
    shown_turn = current_turn(shown)
    earlier = shown[:-len(shown_turn)] if shown_turn else shown
    full_file.write_text("\n\n".join(line_of(e, FULL_CALL_LIMIT, FULL_RESULT_LIMIT, 10**9) for e in shown), encoding="utf-8")
    memory = transcript.parent / "memory"
    return judge_turn(payload, session, started, earlier, shown_turn, full_file,
                      rules(payload, transcript), prior_reflections(transcript), memory if memory.is_dir() else None, outcome)


def judge_turn(payload: dict, session: str, started: float, earlier: list[dict], shown_turn: list[dict],
               full_file: Path, rule_text: str, prior: str, memory: Path | None = None,
               outcome: dict | None = None) -> tuple[str, dict | None]:
    final = payload.get("last_assistant_message") or ""
    text = (
        f"RULES\n{rule_text}\n\n"
        f"PRIOR REFLECTIONS\n{prior}\n\n"
        f"STATE\n{session_state(payload.get('cwd') or str(Path.cwd()))}\n\n"
        f"CONVERSATION\nEARLIER (context only)\n{conversation(earlier)}\n\n"
        f"THIS TURN (review only this)\n{conversation(shown_turn)}\n\n"
        f"FINAL MESSAGE\n{clip(final, CONVERSATION_BUDGET)}\n\n"
        f"{analysis_section(payload)}"
        f"FULL TURN\n{full_file}\n"
    )
    if os.environ.get("REFLECT_DRY"):
        (TURNS_DIR / f"{session}.input.txt").write_text(text, encoding="utf-8")
        return f"dry: input {len(text)} chars, read {round(time.monotonic() - started, 1)}s", None
    dirs = [TURNS_DIR] + ([memory] if memory is not None else [])
    cwd = payload.get("cwd") or str(Path.cwd())

    chosen, config_error = codex_project(cwd)
    codex_error, codex_info = config_error, None
    if chosen:
        answer, codex_error, codex_info = codex_review(text, cwd, session, started)
        if answer:
            seconds = round(time.monotonic() - started, 1)
            verdict = answer["verdict"]
            log({"session": session, "cwd": cwd, "judge": "codex", "verdict": verdict, "first_verdict": None, "second_verdict": None, "first": None, "cost": 0.0, "seconds": seconds, "error": None, "codex": codex_info, "problems": answer["problems"]})
            if verdict == "problem":
                answer = {**answer, "problems": [p for p in answer["problems"] if p.get("kind") in SERIOUS_KINDS]}
            return f"codex: {verdict}, {seconds}s, codex job {codex_info.get('job')} {codex_info['seconds']}s", answer if verdict == "problem" and answer["problems"] else None

    answer, cost, error = ask(FIRST_MODEL, ["ok", "problem", "unsure"], text, cwd, dirs, started)
    first_verdict = answer["verdict"] if answer else "failed"
    first = {"model": FIRST_MODEL, "verdict": first_verdict, "problems": answer["problems"] if answer else []}
    second_verdict = None
    judge = FIRST_MODEL
    if answer and answer["verdict"] in ("problem", "unsure"):
        first_answer = json.dumps(answer, ensure_ascii=False)
        second_text = f"{text}\nFIRST REVIEWER ANSWER\n{first_answer}\n\nDecide `ok` or `problem`; `unsure` is not open to you.\n"
        second, second_cost, error = ask(SECOND_MODEL, ["ok", "problem"], second_text, cwd, dirs, started)
        cost += second_cost
        judge = f"{FIRST_MODEL}+{SECOND_MODEL}"
        answer = second
        second_verdict = second["verdict"] if second else "failed"
    seconds = round(time.monotonic() - started, 1)
    verdict = answer["verdict"] if answer else "failed"
    if not answer and outcome is not None:
        outcome["no_verdict"] = True
    log({"session": session, "cwd": cwd, "judge": judge, "verdict": verdict, "first_verdict": first_verdict, "second_verdict": second_verdict, "first": first, "cost": round(cost, 4), "seconds": seconds, "error": error or None, **({"codex_error": codex_error, "codex": codex_info} if codex_error else {}), "problems": answer["problems"] if answer else []})
    if verdict == "problem":
        answer = {**answer, "problems": [p for p in answer["problems"] if p.get("kind") in SERIOUS_KINDS]}
    first_summary = json.dumps(first, ensure_ascii=False)
    fell_back = f", codex fell back: {codex_error}" if codex_error else ""
    return f"{judge}: {verdict}, ${cost:.4f}, {seconds}s; first={first_summary}{', ' + error if error else ''}{fell_back}", answer if verdict == "problem" and answer["problems"] else None


def codex_rules(cwd: Path) -> str:
    """Find the Codex global and project AGENTS instructions for the turn's working directory."""
    project_dirs = []
    for folder in (cwd, *cwd.parents):
        project_dirs.append(folder)
        if (folder / ".git").exists():
            break
    else:
        project_dirs = [cwd]
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
    parts = []
    for folder in [home, *reversed(project_dirs)]:
        for name in ("AGENTS.override.md", "AGENTS.md"):
            path = folder / name
            try:
                with path.open(encoding="utf-8") as source:
                    text = source.read(RULES_LIMIT + 1)
            except (OSError, UnicodeError):
                continue
            if text.strip():
                parts.append(f"--- {path}\n{clip(text, RULES_LIMIT)}")
                break
    return "\n\n".join(parts) or "(none)"


def codex_history(history: list[dict]) -> tuple[list[dict], str]:
    events, prior = [], []
    reflected = False
    for entry in history:
        role, text = entry.get("role"), entry.get("text")
        if not isinstance(text, str) or not text:
            continue
        if role == "reflection":
            events.append({"kind": "event", "stamp": "", "text": text})
            wake = text.split("\n\n", 1)[0]
            prior.append(f"WAKE: {clip(wake, TEXT_LIMIT)}")
            reflected = False
        elif role in ("user", "assistant"):
            events.append({"kind": role, "stamp": "", "text": text})
            if prior and role == "assistant" and REFLECTION_REPLY.search(text):
                prior.append(f"REPLY: {clip(text, TEXT_LIMIT)}")
                reflected = True
            elif role == "user" and reflected:
                prior.append(f"USER: {clip(text, TEXT_LIMIT)}")
    return events, "\n".join(prior)[-PRIOR_LIMIT:] or "(none)"


CODEX_TOOLS = {
    "commandExecution": (("command", "cwd"), "aggregatedOutput"),
    "fileChange": (("changes",), "status"),
    "mcpToolCall": (("arguments",), "result"),
    "dynamicToolCall": (("arguments",), "contentItems"),
    "collabAgentToolCall": (("tool", "receiverThreadIds", "prompt"), "agentsStates"),
    "webSearch": (("query", "action"), "status"),
    "imageView": (("path",), "status"),
    "imageGeneration": (("revisedPrompt",), "result"),
    "functionCallOutput": (("name", "namespace"), "output"),
}


def codex_item_stamp(milliseconds) -> str:
    if isinstance(milliseconds, int):
        try:
            return datetime.fromtimestamp(milliseconds / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        except (OverflowError, OSError, ValueError):
            pass
    return ""


def codex_turn_events(owner_text: str, final: str, items: list[dict]) -> list[dict]:
    """Translate native app-server completed items explicitly. Owner text comes only from the hub."""
    events = [{"kind": "user", "stamp": "", "text": owner_text}]
    for item in items:
        kind = item.get("type")
        completed = codex_item_stamp(item.get("completedAtMs"))
        if kind == "agentMessage" and item.get("phase") != "final_answer":
            text = item.get("text")
            if isinstance(text, str) and text and text != final:
                events.append({"kind": "assistant", "stamp": completed, "text": text})
        if not isinstance(kind, str) or kind not in CODEX_TOOLS:
            continue
        inputs, output = CODEX_TOOLS[kind]
        name = kind
        if kind == "mcpToolCall":
            name = f"{item.get('server')}/{item.get('tool')}"
        elif kind == "dynamicToolCall":
            name = item.get("tool") or kind
        args = {key: item[key] for key in inputs if key in item}
        start = codex_item_stamp(item.get("startedAtMs"))
        events.append({"kind": "tool_use", "stamp": start, "name": name, "args": json.dumps(args, ensure_ascii=False)})
        status = item.get("status")
        failed = status in ("failed", "declined", "interrupted") or item.get("exitCode") not in (0, None) or item.get("success") is False
        result = item.get("error") or item.get(output)
        duration = item.get("durationMs")
        if result is not None or status is not None or failed:
            result = result if result is not None else status
            text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
            events.append({"kind": "tool_result", "stamp": completed, "text": text, "error": failed,
                           "took": duration / 1000 if isinstance(duration, int) else seconds_between(start, completed)})
    return events


class CodexReviewUncertain(Exception):
    pass


def review_codex_telegram(payload: dict) -> str | None:
    """Run the same after-answer review for owner turns received through the Codex app-server."""
    if payload.get("origin") != "owner" or os.environ.get(CHILD_ENV) or not feature_enabled("reflection"):
        return None
    started = time.monotonic()
    cwd, session_id, turn_id, owner_text, final = (
        payload.get(key) for key in ("cwd", "session_id", "turn_id", "owner_text", "last_assistant_message")
    )
    if not all(isinstance(value, str) for value in (cwd, session_id, turn_id, owner_text, final)):
        return None
    if not session_id or not turn_id or not final or not Path(cwd).is_absolute():
        return None
    history, items = payload.get("history", []), payload.get("items", [])
    if not all(isinstance(value, list) and all(isinstance(entry, dict) for entry in value) for value in (history, items)):
        return None
    turn = codex_turn_events(owner_text, final, items)
    if len(final) < TRIVIAL_REPLY and not any(event["kind"] == "tool_use" for event in turn):
        return None
    past, prior = codex_history(history)
    earlier = window([*past, turn[0]])[:-1]
    key = hashlib.sha256(json.dumps([session_id, turn_id]).encode("utf-8")).hexdigest()
    session = f"codex-telegram-{key}"
    # Keep claims beyond the lifetime of the transcript evidence. A Hub stopped for days can still replay a turn.
    results = TURNS_DIR / "telegram-results"
    results.mkdir(parents=True, exist_ok=True)
    result_file = results / f"{key}.json"
    full_file = TURNS_DIR / f"{session}.md"
    try:
        # An empty claim records that a judge may have run, but its verdict was never committed.
        with result_file.open("x", encoding="utf-8") as claim:
            os.fsync(claim.fileno())
    except FileExistsError:
        data = result_file.read_text(encoding="utf-8")
        if not data:
            raise CodexReviewUncertain("Existing claim has no completed verdict")
        wake = json.loads(data)
        if wake is None or isinstance(wake, str) and wake.startswith(f"{WAKE_MARKER} "):
            return wake
        raise CodexReviewUncertain("Saved verdict is invalid")
    if full_file.exists():
        raise CodexReviewUncertain("Existing transcript claim predates the result cache")
    prune_turns()
    full_file.write_text("\n\n".join(line_of(e, FULL_CALL_LIMIT, FULL_RESULT_LIMIT, 10**9) for e in [*earlier, *turn]),
                         encoding="utf-8")
    _, problem = judge_turn(payload, session, started, earlier, turn, full_file, codex_rules(Path(cwd)), prior)
    wake = reason(problem) if problem else None
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=results, delete=False) as output:
            staged = Path(output.name)
            json.dump(wake, output, ensure_ascii=False)
            output.flush()
            os.fsync(output.fileno())
        staged.replace(result_file)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)
    return wake


def reason(answer: dict) -> str:
    items = [f"{i}. {p['what']} ({p['evidence']}). Do: {p['fix']}" for i, p in enumerate(answer["problems"][:MAX_PROBLEMS], 1)]
    return (
        f"{WAKE_MARKER} Reflection on your previous answer, which has already been sent to the user:\n" + "\n".join(items) + "\n\n"
        "Start a SHORT follow-up message with a \"Reflection:\" block, written in the user's language, where each item goes on its own line in the first person, "
        "as your own reflection: what you missed and what you have done about it now (\"I did not find out X — I found out: …\", \"I did not do Y — I did it\"). "
        "Where an item is wrong, say briefly why. Where an item is right and something in the sent answer is incomplete or wrong "
        "(anything: a paragraph, a list, an explanation, a number, a conclusion, a recommendation), a note about the gap is not enough: "
        "send that part again, corrected and whole, so the user can read it instead of the old one. "
        "Do not repeat the parts the items do not touch. "
        "No \"the hook said\", \"it found\", \"a remark\"."
    )


def wake_file(payload: dict) -> Path:
    session = re.sub(r"[^\w-]", "_", str(payload.get("session_id") or "none"))
    return WAKE_DIR / f"{session}.stamp"


def arm_wake_guard(payload: dict) -> None:
    """Written when the hook wakes the assistant: the next Stop of the session is the woken turn's."""
    WAKE_DIR.mkdir(parents=True, exist_ok=True)
    wake_file(payload).write_text(str(time.time()), encoding="utf-8")


def guard_hit(payload: dict) -> bool:
    """True once after a wake within WAKE_GUARD_SECONDS; the stamp is cleared either way."""
    stamp = wake_file(payload)
    if not stamp.is_file():
        return False
    try:
        fresh = time.time() - float(stamp.read_text(encoding="utf-8")) < WAKE_GUARD_SECONDS
    except ValueError:
        fresh = False
    stamp.unlink(missing_ok=True)
    return fresh


def started_by_wake(transcript: Path) -> bool:
    """The turn under review began with our own wake text: it sits after the user's last message
    in a line that is not the assistant's own."""
    if not transcript.is_file():
        return False
    lines = tail_lines(transcript)
    own = (WAKE_MARKER, *SIBLING_WAKE_MARKS)
    last_user = max((i for i, line in enumerate(lines) if any(k == "user" and not any(m in t for m in own) for k, _, t in line_events([line]))), default=-1)
    return any(WAKE_MARKER in line and not re.search(r'"type"\s*:\s*"assistant"', line) for line in lines[last_user + 1:])


def notice_due(payload: dict) -> bool:
    """True once per turn: the digest of the turn last told about is kept per session."""
    turn = hashlib.sha256(json.dumps([payload.get("transcript_path"), payload.get("last_assistant_message")]).encode("utf-8")).hexdigest()
    stamp = wake_file(payload).with_suffix(".noverdict")
    try:
        if stamp.read_text(encoding="utf-8") == turn:
            return False
    except OSError:
        pass
    WAKE_DIR.mkdir(parents=True, exist_ok=True)
    stamp.write_text(turn, encoding="utf-8")
    return True


def skipped(payload: dict) -> bool:
    entry = os.environ.get("CLAUDE_CODE_ENTRYPOINT", "")
    if bool(os.environ.get(CHILD_ENV)) or entry.startswith("sdk") or os.environ.get("CLAUDE_CODE_SESSION_ATTENDED") == "0" or bool(payload.get("stop_hook_active")):
        return True
    if guard_hit(payload):
        return True
    return started_by_wake(resolve_transcript(payload.get("transcript_path"), payload.get("session_id")))


def replay(transcript: Path, line: int) -> None:
    """Review the turn that ends before `line` (1-based) of a transcript; print, never block."""
    last = ""
    with tempfile.TemporaryDirectory() as tmp:
        cut = Path(tmp) / transcript.name
        with transcript.open(encoding="utf-8") as source, cut.open("w", encoding="utf-8") as dest:
            for _, raw in zip(range(line - 1), source):
                dest.write(raw)
                try:
                    entry = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if entry.get("type") == "assistant" and not entry.get("isSidechain"):
                    texts = [b.get("text", "") for b in (entry.get("message") or {}).get("content") or [] if isinstance(b, dict) and b.get("type") == "text"]
                    last = "\n".join(t for t in texts if t.strip()) or last
        (Path(tmp) / "memory").mkdir()
        memory = transcript.parent / "memory" / "MEMORY.md"
        if memory.is_file():
            shutil.copyfile(memory, Path(tmp) / "memory" / "MEMORY.md")
        payload = {"transcript_path": str(cut), "session_id": f"replay-{line}", "cwd": os.getcwd(), "last_assistant_message": last}
        what, answer = review(payload)
    print(what)
    print(json.dumps(answer, ensure_ascii=False, indent=1) if answer else "no block")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) == 4 and sys.argv[1] == "--replay":
        replay(Path(sys.argv[2]), int(sys.argv[3]))
        return
    if sys.argv[1:] == ["--codex-telegram"]:
        sys.stdin.reconfigure(encoding="utf-8")
        try:
            payload = json.load(sys.stdin)
            wake = review_codex_telegram(payload)
        except Exception as e:  # The Hub can report uncertainty without sending an unverified wake.
            log({"judge_input": "codex-telegram", "verdict": "uncertain", "error": f"{type(e).__name__}: {str(e)[:300]}"})
            sys.exit(CODEX_UNCERTAIN_EXIT)
        if wake:
            sys.stderr.reconfigure(encoding="utf-8")
            sys.stderr.write(wake)
            sys.exit(WAKE_EXIT)
        return
    payload = json.load(sys.stdin)
    if skipped(payload):
        return
    outcome: dict = {}
    try:
        _, answer = review(payload, outcome)
    except Exception as e:  # a broken reviewer must never hold the turn
        log({"session": payload.get("session_id"), "verdict": "crashed", "error": f"{type(e).__name__}: {str(e)[:300]}"})
        outcome["no_verdict"] = True
        answer = None
    if outcome.get("no_verdict") and notice_due(payload):
        arm_wake_guard(payload)
        sys.stderr.reconfigure(encoding="utf-8")
        sys.stderr.write(NO_VERDICT_NOTICE)
        sys.exit(WAKE_EXIT)
    if answer:
        arm_wake_guard(payload)
        sys.stderr.reconfigure(encoding="utf-8")
        sys.stderr.write(reason(answer))
        sys.exit(WAKE_EXIT)


if __name__ == "__main__":
    main()
