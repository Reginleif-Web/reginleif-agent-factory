Claude subagents are the default executor of work that volunteers do not take (complex work, reviews, second attempts
after a volunteer's failure). Codex agents run only when the user asks to move work to Codex; such a request is carried
out without pushback, through the `codex` subagent (a layer over `{{CLONE}}/features/codex/tools/codex-run.py`), within
the budget caps the script enforces (90% of the weekly usage, 20 points per day). You yourself do the framing, the plan,
the architectural decisions and the final check of only the critical changes (security, data, public interfaces).
