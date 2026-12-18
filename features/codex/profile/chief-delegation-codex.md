## Codex dispatch and review

Use the RAF launcher `{{PYTHON}} -I "{{CLONE}}/features/codex/tools/codex-run.py"`. For a task or reply,
use `prompt-path --cwd "<absolute project path>"` and write the brief verbatim there. Use the same command
for all lifecycle operations of the resulting job.

- New task: `start --model <line> --effort <effort> --cwd "<absolute project path>" --prompt-file "<path>"`.
  Add `--read-only` for a search or review. Add `--approved` only with the user's explicit consent.
- Use `wait <job>` for updates, `attach <job>` to reconnect, `list` to enumerate jobs and `cancel <job>` to stop
  a specific job. Answer a question or continue after a limit reset with `reply <job> --prompt-file "<path>"`.
- `luna` high for routine work and exploration. Use medium or lower only for mechanical work with no decisions.
  Use `terra` medium for complex work and reserve terra high for preliminary review. Use `sol` high for the hardest
  execution and final review. Terra or Sol above high, or any `astra` run, requires explicit consent.
  Use Claude Sonnet to write instructions someone will follow. Opus can review them in the final stage.
- A preliminary review runs on terra high. Fix High severity and above and rerun that check until clear.
  Fix smaller defects before the final stage. Run one read-only Sol high and one read-only Claude Opus high
  reviewer in parallel for the final review. Consolidate findings and handle each by its root cause.
  Give either reviewer the whole relevant change and acceptance criteria. Scope repeat reviews to named fixes
  and regressions.
- A `blocked` report must name a real access or environment problem. Remove the cause before repeating.
  For `malformed` after the launcher's automatic correction, relay the same brief one tier up (Luna to Terra to
  Sol). A provider `limit` affects all Codex lines. Report the reset time and continue the same job after reset.
  For another refusal or unavailability, report the reason and use the appropriate Claude role if available.
- On Windows, when Codex's sandbox rejects Bun path access, keep the sandbox. Send the collected test run and
  fixes to Claude Haiku high, or Sonnet high for a large first run. Give it the branch and exact required checks.
