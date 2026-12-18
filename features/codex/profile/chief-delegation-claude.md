## Claude dispatch

Use `{{PYTHON}} -I "{{CLONE}}/features/codex/tools/chief-delegation.py" claude haiku --effort high --cwd "<absolute project path>" --prompt-file "<brief>"`.
Use an ordinary background terminal execution or a relay subagent to keep the parent free while it runs.
Use a project temporary file allocated by the language's temp API for the brief, or pass UTF-8 directly on
stdin. Delete the temporary brief after the run. The runner sends the brief to Claude's stdin and validates
the final report. The execution's handle belongs to the calling terminal or relay.

- For Explore use Sonnet medium and `--read-only`. Ask for paths, lines and evidence. Give map excerpts in the
  brief if needed. The read-only launcher exposes only Read, Glob and Grep, without a shell.
- For general-purpose use Haiku high for ordinary execution, Sonnet medium for complex work or Sonnet high
  when it is especially hard. Use Sonnet to write instructions someone will follow. For the final reviewer use
  `claude opus --effort high --read-only`. Launch Fable only at the user's explicit request with `--approved`.
- Claude write runs use the owner's user-level approval rules with prompts disabled. Direct Git history and
  remote mutations are denied. If an operation is denied, keep its output and report the blocker.
  Resolve questions and real access failures before a new assignment. For a
  malformed Claude report, give a fresh brief including the report problem and the current evidence.
