"""Fake codex-run.py for the reflection hook's Codex judge: prints what FAKE_CODEX_RUN says, starts nothing, waits for nothing.

FAKE_CODEX_RUN is JSON: {"log": <file>, "start": <object>, "start_exit": <int>, "wait": <object>, "wait_exit": <int>}.
Every call appends {"argv": [...]} to the log file; `start` adds the prompt it was given and deletes the prompt file like the real launcher
does for a file named codex-prompt-*.md. `cancel` and `cleanup` print an empty object.
The tests call `handle` in process (a Python start per launcher call would dominate the suite) and run the script itself once.
"""
import json
import os
import sys
from pathlib import Path


def handle(args, spec):
    """(stdout text, exit code) of one launcher call."""
    entry = {"argv": args}
    if args[0] == "start":
        prompt = Path(args[args.index("--prompt-file") + 1])
        entry["prompt"] = prompt.read_text(encoding="utf-8")
        if prompt.name.startswith("codex-prompt-"):
            prompt.unlink()
    with open(spec["log"], "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")
    if args[0] in ("start", "wait"):
        return json.dumps(spec[args[0]]) + "\n", spec.get(f"{args[0]}_exit", 0)
    return "{}\n", 0


if __name__ == "__main__":
    text, code = handle(sys.argv[1:], json.loads(os.environ["FAKE_CODEX_RUN"]))
    sys.stdout.write(text)
    sys.exit(code)
