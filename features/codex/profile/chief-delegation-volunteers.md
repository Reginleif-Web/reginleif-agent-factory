## Volunteer dispatch

Try a volunteer first for simple searches, log analysis, mechanical edits and tests. Use the existing RAF
launcher `{{PYTHON}} -I "{{CLONE}}/features/volunteers/tools/volunteer-run.py"`.

- Run `prompt-path --cwd "<absolute project path>"`, then write the brief verbatim to the returned path.
- Run `start --cwd "<absolute project path>" --prompt-file "<path>"`. Add `--read-only` for searches.
  The launcher picks a free model and returns the job ID immediately.
- Use `wait <job>` for updates, `attach <job>` to reconnect, `list` to enumerate jobs and `cancel <job>` to stop one.
  Answer the report's Questions section using a fresh prompt path and `reply <job> --prompt-file "<path>"`.
- If the launcher refuses, its models are exhausted or the report is malformed after correction, retain the
  reason and use the next eligible Codex or Claude route below. The volunteer checkout allowlist still applies.
