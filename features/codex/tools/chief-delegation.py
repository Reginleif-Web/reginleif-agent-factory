"""Render the Telegram chief engineer's delegation policy and run its Claude fallback."""

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve()
REPO = SCRIPT.parents[3]
CLAUDE_MODELS = ("haiku", "sonnet", "opus", "fable")
CLAUDE_EFFORTS = ("low", "medium", "high", "xhigh", "max")
# Claude command permission patterns. User-approved programs still have the owner's normal system rights.
GIT_MUTATIONS = ("commit", "push", "reset", "clean", "rebase", "merge", "remote", "worktree",
                 "config", "branch -d", "branch -D", "branch --delete")


def load_tool(name):
    spec = importlib.util.spec_from_file_location(name, REPO / "base" / "tools" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def profile(rig_dir):
    state = json.loads((rig_dir / "state.json").read_text(encoding="utf-8-sig"))
    features = state.get("features") if isinstance(state, dict) else None
    if not isinstance(features, dict) or any(type(features.get(key, False)) is not bool
                                             for key in ("codex", "volunteers")):
        raise ValueError("Invalid delegation feature switches in RAF state.json")
    codex = features.get("codex", False)
    volunteers = features.get("volunteers", False)
    parts = ["chief-delegation.md"]
    if volunteers:
        parts.append("chief-delegation-volunteers.md")
    if codex:
        parts.append("chief-delegation-codex.md")
    parts.append("chief-delegation-claude.md")
    if not codex:
        parts.append("chief-delegation-claude-review.md")
    rules = SCRIPT.parents[1] / "profile"
    text = "\n\n".join((rules / part).read_text(encoding="utf-8").strip() for part in parts)
    return (text.replace("{{PYTHON}}", "python" if os.name == "nt" else "python3")
                .replace("{{CLONE}}", REPO.as_posix())
                + "\n\n## Executor report\n\nRequire this report from each delegated executor.\n\n"
                + load_tool("run-report").REPORT_FORM)


def claude_args(executable, model, effort, read_only, approved=False):
    if model not in CLAUDE_MODELS or effort not in CLAUDE_EFFORTS or (model == "opus" and not read_only):
        raise ValueError("Unsupported Claude model, effort or tool mode")
    if model == "fable" and not approved:
        raise ValueError("Fable requires explicit user approval (--approved)")
    args = [executable, "--print", "--output-format", "json", "--no-session-persistence",
            "--model", model, "--effort", effort, "--strict-mcp-config",
            "--permission-prompts", "none", "--no-chrome"]
    if read_only:
        return args + ["--restricted", "--safe-mode", "--permission-mode", "dontAsk",
                       "--tools", "Read,Glob,Grep"]
    return args + ["--setting-sources", "user", "--permission-mode", "acceptEdits",
                   "--tools", "Read,Glob,Grep,Edit,Write,NotebookEdit,Bash",
                   "--disallowedTools", "Agent,Task,EnterWorktree,ExitWorktree",
                   *(f"Bash(git {subcommand}:*)" for subcommand in GIT_MUTATIONS)]


def run_claude(args):
    if not args.cwd.is_absolute() or not args.cwd.is_dir():
        raise ValueError("The Claude assignment needs an absolute, existing project directory")
    executable = shutil.which("claude")
    if not executable:
        raise ValueError("Claude Code executable is unavailable")
    argv = claude_args(executable, args.model, args.effort, args.read_only, args.approved)
    report = load_tool("run-report")
    task = args.prompt_file.read_text(encoding="utf-8-sig") if args.prompt_file else sys.stdin.read()
    if not task.strip():
        raise ValueError("The Claude assignment is empty")
    mode = ("Search or review with read-only tools."
            if args.read_only else "Use the owner's configured permissions. Run the required checks.")
    prompt = (f"{task.rstrip()}\n\nYou are the executor for this assignment. {mode}\n"
              "Read the applicable project instructions. Keep evidence concise. "
              "Do not delegate, commit or push.\n\n"
              + report.DECISION_RULES + "\n" + report.REPORT_FORM)
    job = load_tool("process-job")
    process, owner = job.start(argv, cwd=args.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE)
    try:
        output, error = process.communicate(prompt.encode("utf-8"))
    finally:
        job.close(owner)
    try:
        result = json.loads(output)
    except ValueError:
        result = {}
    message = result.get("result") if isinstance(result, dict) else None
    if process.returncode or not isinstance(message, str) or result.get("is_error") is not False:
        if not message:
            message = error.decode("utf-8", errors="replace").strip()
        raise ValueError(message or "Claude Code returned no result")
    status, invalid = report.validate_report(message)
    print(message)
    if status is None:
        raise ValueError(f"malformed report: {invalid}")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    render = commands.add_parser("profile")
    render.add_argument("--rig-dir", type=Path, required=True)
    claude = commands.add_parser("claude")
    claude.add_argument("model", choices=CLAUDE_MODELS)
    claude.add_argument("--effort", choices=CLAUDE_EFFORTS, required=True)
    claude.add_argument("--cwd", type=Path, required=True)
    claude.add_argument("--read-only", action="store_true")
    claude.add_argument("--approved", action="store_true", help="explicit user approval for a Fable run")
    claude.add_argument("--prompt-file", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "profile":
            print(profile(args.rig_dir), end="")
        else:
            run_claude(args)
    except (OSError, ValueError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
