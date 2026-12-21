# Content index

The Codex chief engineer in Telegram loads its delegation profile from
`features/codex/profile` through `features/codex/tools/chief-delegation.py`.
RAF's installed feature switches select the Codex and volunteer routes at launch.
The profile is scoped to the conversational chief engineer.

| Kind | Path or event | Part | Order | Target | Platform | Enabled-feature condition | Matcher | Command | Args | Timeout | statusMessage | asyncRewake |
|---|---|---|---|---|---|---|---|---|---:|---|---|
| Rule | `base/rules/claude-compact-instructions.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-addressing-the-user.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-global-rules-vs-project-memory.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-global-rules-vs-project-memory-telegram-on.md` | base | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-global-rules-vs-project-memory-telegram-off.md` | base | — | claude | all | `telegram` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-global-rules-vs-project-memory-after-telegram.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-ask-driven-development.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-ask-driven-development-telegram-on.md` | base | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-ask-driven-development-telegram-off.md` | base | — | claude | all | `telegram` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-ask-driven-development-after-telegram.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-every-message-gets-an-answer.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-every-message-gets-an-answer-telegram-on.md` | base | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-every-message-gets-an-answer-telegram-off.md` | base | — | claude | all | `telegram` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-every-message-gets-an-answer-after-telegram.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-writing-to-the-user.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-writing-to-the-user-telegram-on.md` | base | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-writing-to-the-user-telegram-off.md` | base | — | claude | all | `telegram` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-fixing-a-sent-answer.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-blockers-go-first.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-review-and-engineering-method.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-01-heading.md` | base | 01.01 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-02-fable.md` | base | 01.02 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-03-routing-codex-on-volunteers-on.md` | base | 01.03 | claude | all | `codex` on; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-03-routing-codex-on-volunteers-off.md` | base | 01.03 | claude | all | `codex` on; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-03-routing-codex-off-volunteers-on.md` | base | 01.03 | claude | all | `codex` off; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-03-routing-codex-off-volunteers-off.md` | base | 01.03 | claude | all | `codex` off; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-04-most-tasks-codex-on.md` | base | 01.04 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-04-most-tasks-codex-off.md` | base | 01.04 | claude | all | `codex` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-04-instructions-codex-on.md` | base | 01.04 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-04-instructions-codex-off.md` | base | 01.04 | claude | all | `codex` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-05-complex-tasks-codex-on.md` | base | 01.05 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-05-complex-tasks-codex-off.md` | base | 01.05 | claude | all | `codex` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-06-final-review-codex-on.md` | base | 01.06 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-06-final-review-codex-off.md` | base | 01.06 | claude | all | `codex` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-07-leftovers.md` | base | 01.07 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-01-subagent-models-08-agent-guidance.md` | base | 01.08 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-01-heading.md` | base | 02.01 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-02-context-cost.md` | base | 02.02 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-03-orchestrator.md` | base | 02.03 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-04-locating-codex-on-volunteers-on.md` | base | 02.04 | claude | all | `codex` on; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-04-locating-codex-on-volunteers-off.md` | base | 02.04 | claude | all | `codex` on; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-04-locating-codex-off-volunteers-on.md` | base | 02.04 | claude | all | `codex` off; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-04-locating-codex-off-volunteers-off.md` | base | 02.04 | claude | all | `codex` off; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-05-mechanical-chain-codex-on-volunteers-on.md` | base | 02.05 | claude | all | `codex` on; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-05-mechanical-chain-codex-on-volunteers-off.md` | base | 02.05 | claude | all | `codex` on; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-05-mechanical-chain-codex-off-volunteers-on.md` | base | 02.05 | claude | all | `codex` off; `volunteers` on | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-05-mechanical-chain-codex-off-volunteers-off.md` | base | 02.05 | claude | all | `codex` off; `volunteers` off | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-06-main-session-decisions.md` | base | 02.06 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-07-subagent-reports.md` | base | 02.07 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-08-model-and-effort.md` | base | 02.08 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-09-session-instructions.md` | base | 02.09 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-10-cleanup-approval.md` | base | 02.10 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-11-read-files.md` | base | 02.11 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-12-estimates.md` | base | 02.12 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-13-limit-pause.md` | base | 02.13 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-delegation-02-main-context-14-scan-skills.md` | base | 02.14 | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-commits.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-no-heredocs.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-windows-commands-go-through-bash.md` | base | — | claude | Windows | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-background-tasks-and-monitors.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/claude-compacting-the-context.md` | base | — | claude | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-specs-are-living-documents.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-temporary-files.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-tests-and-runs.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-finishing-a-stage.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-missing-tools.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-references-and-visual-work.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `base/rules/shared-code-map.md` | base | — | shared | all | always | — | — | — | — | — | — |
| Rule | `features/analysis-gate/rules/claude-analysis-gate.md` | analysis-gate | — | claude | all | `analysis-gate` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-01-heading.md` | codex | 03.01 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-02-orchestrator-codex-volunteers-on.md` | codex | 03.02 | claude | all | `codex` on; `volunteers` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-02-orchestrator-codex-volunteers-off.md` | codex | 03.02 | claude | all | `codex` on; `volunteers` off | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-03-background.md` | codex | 03.03 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-04-prompt-and-commands.md` | codex | 03.04 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-05-models.md` | codex | 03.05 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-06-parallel-work.md` | codex | 03.06 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-07-commits.md` | codex | 03.07 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-09-brief.md` | codex | 03.09 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-10-failure.md` | codex | 03.10 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-11-review.md` | codex | 03.11 | claude | all | `codex` on | — | — | — | — | — | — |
| Rule | `features/codex/rules/claude-delegation-03-codex-08-windows-bun-tests.md` | codex | 03.08 | claude | Windows | `codex` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-01-heading.md` | volunteers | 04.01 | claude | Windows | `volunteers` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-02-executor.md` | volunteers | 04.02 | claude | Windows | `volunteers` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-03-task-ownership-codex-on.md` | volunteers | 04.03 | claude | Windows | `volunteers` on; `codex` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-03-task-ownership-codex-off.md` | volunteers | 04.03 | claude | Windows | `volunteers` on; `codex` off | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-04-background.md` | volunteers | 04.04 | claude | Windows | `volunteers` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-05-allowlist-codex-on.md` | volunteers | 04.05 | claude | Windows | `volunteers` on; `codex` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-05-allowlist-codex-off.md` | volunteers | 04.05 | claude | Windows | `volunteers` on; `codex` off | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-06-failure-codex-on.md` | volunteers | 04.06 | claude | Windows | `volunteers` on; `codex` on | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-06-failure-codex-off.md` | volunteers | 04.06 | claude | Windows | `volunteers` on; `codex` off | — | — | — | — | — | — |
| Rule | `features/volunteers/rules/claude-delegation-04-volunteers-07-commits.md` | volunteers | 04.07 | claude | Windows | `volunteers` on | — | — | — | — | — | — |
| Rule | `features/telegram/rules/claude-attention-chime.md` | telegram | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `features/telegram/rules/claude-telegram-mode.md` | telegram | — | claude | all | `telegram` on | — | — | — | — | — | — |
| Rule | `features/skills/rules/claude-measurement-runs.md` | skills | — | claude | all | `skills` on | — | — | — | — | — | — |
| Rule | `features/js-ts-rules/rules/shared-js-ts-code-conventions.md` | js-ts-rules | — | shared | all | `js-ts-rules` on | — | — | — | — | — | — |
| Rule | `features/subagent-tasks-guard/rules/claude-subagent-tasks-guard.md` | subagent-tasks-guard | — | claude | all | `subagent-tasks-guard` on | — | — | — | — | — | — |
| Rule | `features/session-renewal/rules/claude-session-renewal.md` | session-renewal | — | claude | all | `session-renewal` on | — | — | — | — | — | — |
| Rule | `features/video-look/rules/shared-video-look.md` | video-look | — | shared | all | `video-look` on | — | — | — | — | — | — |
| Hook | `SessionStart` | base | — | all | always | `compact` | `{{PYTHON}}` | `{{CLONE}}/base/hooks/compact_history.py` | 30 | `Saving pre-compaction history` | — |
| Hook | `SessionStart` | base | — | all | always | — | `{{BASH}}` | `{{CLONE}}/base/hooks/project-tmp.sh` | 60 | — | — |
| Hook | `SessionStart` | base | — | all | always | — | `{{PYTHON}}` | `-I {{CLONE}}/base/hooks/session_record.py start` | 30 | — | — |
| Hook | `SessionEnd` | base | — | all | always | — | `{{PYTHON}}` | `-I {{CLONE}}/base/hooks/session_record.py end` | 30 | — | — |
| Hook | `SessionStart` | codex | — | all | `codex` on | — | `{{PYTHON}}` | `-I {{CLONE}}/features/codex/tools/codex-run.py session-hint` | 10 | — | — |
| Hook | `SessionStart` | volunteers | — | Windows | `volunteers` on | — | `{{PYTHON}}` | `-I {{CLONE}}/features/volunteers/tools/volunteer-run.py session-hint` | 10 | — | — |
| Hook | `PreToolUse` | base | — | all | always | `Bash` | `{{PYTHON}}` | `{{CLONE}}/base/hooks/no_ampersand.py` | — | — | — |
| Hook | `PreToolUse` | base | — | all | always | `Write\|Edit\|NotebookEdit\|Bash` | `{{PYTHON}}` | `{{CLONE}}/base/hooks/system-temp-guard.py` | — | — | — |
| Hook | `PreToolUse` | rtk | — | all | `rtk` on | `Bash` | `rtk hook claude` | — | — | — | — |
| Hook | `PreToolUse` | analysis-gate | — | all | `analysis-gate` on | `Agent` | `{{PYTHON}}` | `{{CLONE}}/features/analysis-gate/hooks/analysis_gate.py` | 30 | `Checking the analysis file` | — |
| Hook | `PreToolUse` | subagent-tasks-guard | — | all | `subagent-tasks-guard` on | `SubagentHandback` | `{{PYTHON}}` | `{{CLONE}}/features/subagent-tasks-guard/hooks/subagent_tasks_guard.py` | 30 | `Checking background tasks of the subagent` | — |
| Hook | `SubagentStop` | subagent-tasks-guard | — | all | `subagent-tasks-guard` on | — | `{{PYTHON}}` | `{{CLONE}}/features/subagent-tasks-guard/hooks/subagent_tasks_guard.py` | 30 | `Checking background tasks of the subagent` | — |
| Hook | `Stop` | reflection | — | all | `reflection` on | — | `{{PYTHON}}` | `-X utf8 {{CLONE}}/features/reflection/hooks/reflect.py` | 330 | `Reflecting on the turn` | `true` |
| Hook | `Stop` | chief-assistant | — | all | `chief-assistant` on | — | `{{PYTHON}}` | `-X utf8 {{CLONE}}/features/chief-assistant/hooks/assist.py` | 330 | `Checking for idle stops` | `true` |
| Hook | `SessionStart` | factory | — | all | always on | — | `bun` | `{{CLONE}}/features/factory/hooks/regulation.ts SessionStart` | 10 | `Loading active Factory regulation` | — |
| Hook | `UserPromptSubmit` | factory | — | all | always on | — | `bun` | `{{CLONE}}/features/factory/hooks/regulation.ts UserPromptSubmit` | 10 | `Checking for Factory regulation changes` | — |
| Hook | `PreToolUse` | factory | — | all | always on | — | `bun` | `{{CLONE}}/features/factory/hooks/regulation.ts PreToolUse` | 10 | `Checking for Factory regulation changes` | — |
| Hook | `PreToolUse` | factory | — | all | always on | — | `bun` | `{{CLONE}}/features/factory/hooks/permission.ts` | 60 | `Checking the Factory rights` | — |

Hook commands run from the clone. In a hook `command`, `{{PYTHON}}`, `{{BASH}}` and `rtk` become absolute paths at apply time (Git Bash on Windows). Elsewhere `{{PYTHON}}` is `python3` on Linux and `python` on Windows. Rule and hook paths use `{{CLONE}}` when rig needs an absolute path.
