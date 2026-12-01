"""Fake `codex exec --json ... -o <last.md> -` for codex-run tests: reads the prompt, emits a finished turn."""
import json
import os
import subprocess
import sys
import importlib.util
from pathlib import Path

# Every process a test starts goes through the shared hidden-window, ledgered starter.
_spawn_spec = importlib.util.spec_from_file_location(
    "process_spawn", Path(__file__).resolve().parents[4] / "base" / "tools" / "process-spawn.py")
process_spawn = importlib.util.module_from_spec(_spawn_spec)
_spawn_spec.loader.exec_module(process_spawn)


def emit(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def main():
    args = sys.argv[1:]
    last = args[args.index("-o") + 1]
    prompt = sys.stdin.read()
    emit(type="thread.started", thread_id="thread-fake")
    # FAKE_CODEX_ROLLOUT: JSON {"file", "record"} - what real Codex does on every call: appends a token_count record
    # with the usage to its session log. FAKE_CODEX_ARGS_FILE: how the program was called.
    rollout = os.environ.get("FAKE_CODEX_ROLLOUT")
    if rollout:
        spec = json.loads(rollout)
        os.makedirs(os.path.dirname(spec["file"]), exist_ok=True)
        with open(spec["file"], "a", encoding="utf-8") as f:
            f.write(json.dumps(spec["record"]) + "\n")
    args_file = os.environ.get("FAKE_CODEX_ARGS_FILE")
    if args_file:
        with open(args_file, "w", encoding="utf-8") as f:
            json.dump({"args": args, "cwd": os.getcwd(), "prompt": prompt}, f)
    env_file = os.environ.get("FAKE_CODEX_ENV_FILE")
    if env_file:
        with open(env_file, "w", encoding="utf-8") as f:
            json.dump(dict(os.environ), f)
    pid_file = os.environ.get("FAKE_CODEX_CHILD_PID")
    if pid_file:
        flags = 0x00000008 | 0x00000200 if os.name == "nt" else 0
        child = process_spawn.popen([sys.executable, "-c", "import time; time.sleep(600)"],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, creationflags=flags,
                                 start_new_session=os.name != "nt")
        with open(pid_file, "w", encoding="utf-8") as f:
            f.write(str(child.pid))
        if os.environ.get("FAKE_CODEX_WAIT"):
            child.wait()
    with open(last, "w", encoding="utf-8") as f:
        f.write(f"fake report ({len(prompt)} prompt chars)\nSTATUS: done\n")
    emit(type="turn.completed")


main()
