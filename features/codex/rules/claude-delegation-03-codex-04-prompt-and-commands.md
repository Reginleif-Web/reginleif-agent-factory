- Prompt: lines `model:`, `effort:`, `mode: write` or `mode: read-only`, `approved: no`, `cwd: <absolute path>`,
  then `task:` and a self-contained assignment with completion criteria. Continue a session: `reply: <job>` + `task:`;
  reconnect after the worker crashed: `attach: <job>`. Stop: `{{PYTHON}} -I "{{CLONE}}/features/codex/tools/codex-run.py" cancel <job>`;
  list: `… list`.
- Over the script's own daily and weekly caps: add the line `over-cap: yes` (also on `reply:`) only when the owner
  explicitly allowed exceeding the limit for this work, never on your own initiative; the real Codex limit still ends a job as `limit`.
