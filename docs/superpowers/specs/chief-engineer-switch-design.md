# Chief engineer switching

The owner selects Claude or Codex with `/raf engineer` in an existing Telegram topic or
`raf engineer [claude|codex]` in the CLI. This selection governs both the Telegram engineer
and the internal RAF engineer. RAF defaults to Claude if there is no saved selection.

`chief-engineer.json` in the active RAF data directory is the sole source of the selection.
It contains `version: 1` and `provider: "claude" | "codex"`. Invalid data rejects the
selection and is never silently replaced. The file is owner-controlled protected RAF data.

## Telegram

The Hub connects to installed Codex through the native app-server using the owner's
authentication and access profile. It sets `approvalPolicy: "never"` when opening or
resuming the thread. Operations prohibited by the access profile fail without an owner
prompt. The Hub passes incoming photos as images and queues outgoing attachments from
`tg_send_file` to the same topic.

Codex polls use `tg_ask_user` and the shared Telegram question handler. It supports
buttons, custom answers, multiple selections and cancellation. The Hub saves accepted
answers before delivery. After an interrupted turn, the next request can use these answers
as historical poll context. Completed commentary is queued before the final answer.
A parked Claude window cannot open a new question in a Codex topic.

When reflection is enabled in RAF, the Hub queues the Codex answer and records a review
for that turn. A repeat uses the saved verdict. If a claimed review has no saved verdict,
RAF records uncertainty without starting another paid review. A new owner turn, explicit
stop or provider switch invalidates an obsolete review. A background shell report does
not consume the latest owner turn. Reflection uses the same judge selection, budget and
fallback policy as RAF.

When Codex opens or resumes a thread, the Hub loads the installed RAF delegation profile.
It describes available executors, model selection, briefing, report format and review.
A completed shell command reports to the provider that owned it at launch. An
unacknowledged result stays available for retry. An interrupted Codex report can be
carried into the next owner turn as diagnostic context. Retrying never reruns the shell
command.

Codex topic controls operate on that same native conversation. `/mode` offers default
and plan as buttons; the choice is stored in the session record and applied again each time
the thread is reopened, and the RAF delegation profile stays in force in plan mode.
`/terminal` shows native status and output and accepts text for an open poll.
Interactive terminal input requires a relay to the same app-server. `/run N` selects
an account for Claude. Codex uses the account configured in its CLI.

`/rename` sets the name of the Codex thread and of the topic, and stores the title; if
Telegram refuses the topic change, the name stays saved and the owner is told. `/info` shows
the thread's model, the account limits named like Claude's (5 hours, Week), and the context
against the autocompact threshold; a released thread shows its last known figures with their age,
and limits the app-server cannot give say why. `/compact` reports the context size before
and after as the app-server reports it, never just that the call succeeded: an unchanged or
unreported size is shown as such. Custom instructions are applied only when Codex compacts
locally; on OpenAI's servers they are ignored and the owner is told. `/compact N` stores a
threshold applied at every reopening (Codex caps it at 90% of the context window, and the
owner is told the limit in force); `/compact auto` removes it. `/cleanup` copies the thread file
into `codex-backups/<session>/` of the RAF directory (newest three kept), compacts, and
releases the process only when the context really shrank; otherwise, or when compaction fails,
the thread stays connected and unchanged and the message names the backup.

The Telegram topic survives switching. The new engineer receives earlier context as
history without inheriting historical commands or approvals. Only the selected provider
receives new owner messages. A switch waits for in-flight work and rolls back if the new
provider cannot be selected. The Hub persists the Codex thread ID and reports connection
errors. It terminates owned processes by identity.

## Internal role

The Control Worker reads the common selection before a new run and writes
`chief-engineer-provider.json` with version, provider and model. Subsequent operations
and restarts use that record. Older runs with `spec.json` and no provider record are
Claude runs. A corrupt pin prevents recovery.

The owner separately sets `chiefEngineer.claudeAgentId` and `chiefEngineer.codexAgentId`
in the database. The selected agent must have the matching `adapterType`. The legacy
`chiefEngineer.agentId` applies only when there is no matching provider-specific assignment
and its adapter matches. The worker checks quota, budget, rights suspension and availability
for the selected agent. Block handling uses the same agent. Existing runs retain their
`task_runs.agent_id` and provider. Configuration errors notify the owner without a model call.

Claude uses the DB's `chiefEngineer.model`. For Codex, the owner sets
`chiefEngineerCodex` in `worker.json` with absolute `codexPath`, `rigPath` and
`modelsCachePath`, plus `model` and `allowedModels`. The model must appear in that list.
`chiefEngineer.maxSeconds` bounds either provider. Claude model names are not translated.

The internal Codex decision adapter uses native `codex exec` within RAF's existing
process and deadline boundary. `--ignore-user-config` isolates role configuration while
preserving authentication and mandatory managed policy. `--ephemeral` disables stored
conversations. The installed model catalog is narrowed to the chosen model with shell,
apply_patch, REPL, search and other tools disabled. The isolated configuration disables
MCP, plugins, planning and questions. Its sandbox is read-only. The decision adapter is
separate from coding workers and accepts the two decision roles under their strict schemas.

The tool audit covers CLI 0.172.0. Other versions or unsupported catalog structures fail
closed until audited. Native observations belong in the reports.

## Readiness

- Exercise both switch directions, refusal and retry.
- Verify topic, context, provider and thread recovery after restart.
- Verify routing to a single provider, including polls and shell reports.
- Exercise ordinary turns without permission prompts, photos in both directions, error
  handling and reconnect.
- Verify both providers for the internal role with unchanged decision rights.
- Record mandatory package checks, native smoke results and any undeployed component.
