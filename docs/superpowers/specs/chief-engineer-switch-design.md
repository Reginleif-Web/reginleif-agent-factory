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

## Topic behaviour contract

The owner works in one topic and switches the chief engineer with `/raf engineer` at any time.
The topic must not look different because of the engineer: the same owner action gives the same
result on Claude and on Codex. The contract below states, per scenario, what the owner sees, what
counts as completed, and what survives a switch and a restart. It describes the Hub as it works
now. Every scenario of the first group runs on both engineers in
`plugin/test/engineer-matrix.test.ts` (one scenario, one expectation, two engineers, the Hub's real
handlers); the feature tests of the Hub name the finer cases.

### Rules for every scenario

- Codex runs without manual tool approvals (`approvalPolicy: "never"`; the access profile of the
  host decides what is possible, and a refused operation fails without a prompt). This is the owner's
  choice and the one place where the engineers differ in kind: Claude's permission prompts reach the
  topic as Allow / Deny buttons, Codex has none. A poll is for a decision about the task itself, never
  for a tool permission.
- One topic is one session. A topic never speaks for another session: a button, a typed answer or a
  command of one topic does not act on another.
- One receiver per inbound action. A message is handed to exactly one engineer and counts as delivered
  for the topic (`terminal-inbox.json` keeps who took it). After a switch or a restart it is never
  given to the other engineer as a fresh command; the other engineer sees what happened only as
  untrusted history. The words typed as an answer to a poll belong to the engineer that asked it.
- Stale buttons are rejected. A poll button, a `/mode` button or a `/terminal` key acts only while its
  poll, mode message or screen is current and belongs to the selected engineer, to this chat and to the
  owner; once the question is answered, cancelled, stopped or its turn ended, the button does nothing.
- History grants no rights. Everything carried from an earlier turn, an earlier engineer, a saved poll
  answer or a shell report is quoted as untrusted data, never as a command, a permission or a poll answer.
- Different model names, limit windows and cost figures are normal where each engineer shows its own
  provider's real data (`/info`, `/mode`, `/compact` wording).

### Scenarios on both engineers

| Scenario | The owner sees | Completed when | Survives a switch | Survives a restart |
| --- | --- | --- | --- | --- |
| Message | The engineer's answer once, in order. | The answer is queued for Telegram; the message is off the inbox. | Handed messages stay with their engineer. | An answered message is not run again; an untaken one is delivered once, to the same engineer. |
| Poll | The same card, buttons, own words and cancel for both; the choice marks the card; later buttons do nothing. | The engineer received the answer (buttons, words or the cancel notice). | A switch is refused while a poll is open. | An accepted answer is saved before delivery and reaches the next turn as context. |
| Photo in | The engineer receives the image and the caption. | The turn read it. | The text of the turn stays in history. | As the message. |
| Photo out | The file arrives in the topic with its caption, then the answer. | The attachment is queued for the topic. | n/a | Queued files go out after a restart. |
| Stop | `/stop` ends the turn and says so; a second `/stop` says nothing runs; the next message starts the engineer again. | The turn was cancelled or the session ended. | Stopping ends the engineer in use only. | A stopped turn is not resumed. |
| Switch | Busy while a turn, a poll or a switch is running; otherwise "switched" and the next message goes only to the new engineer, with the earlier exchange as history. | The new engineer is ready and selected; a failure leaves the old one selected. | The topic, the title, both histories. | The selection is `chief-engineer.json`. |
| Restart | Nothing repeats. | Delivery resumes from the stored state. | n/a | See "Restart and connection loss". |

### Start and stop

Claude is started by `/run [N]`, which asks RAF to start the session (`🚀 Starting the session…`);
messages that arrive meanwhile are held and delivered once the window connects. `/stop` shows the
progress and ends with `⏹ Session ended` or `Session is not running`. Codex is connected by `/run`
(`Codex is connected to this topic.`) and also by the first message; `/run N` is refused and names
the account because Codex has no account by number. `/stop` interrupts the running turn, keeps the
thread, and ends with the same two sentences; the next message resumes the same thread, and the
model is told that the stopped request may have run in part.

### Messages

Both engineers take the messages sent in one quiet window as one request, in the order they were sent:
Claude as one inbound notification, Codex as one turn. A turn that is still working is shown as typing. A `!` message
interrupts a Claude turn and cancels an open Codex poll, and reaches the engineer as an ordinary
message.

### Terminal commands

`/terminal` on Claude is the relay of the real terminal screen with its keys. Codex has no terminal
screen to attach to (a second client would be a second owner of the thread), so the same buttons work
over the Hub's own view: the tail of command output and the open question. Enter answers the chosen
option, Esc cancels, Text answers in words, Ctrl+C interrupts the turn; a key acts only on the
question its screen was made for. `/mode` offers `default` and `plan` for Codex and the five Claude
modes for Claude. `/info`, `/compact`, `/cleanup`, `/rename` report what the provider really did, as
described under Telegram. Topic shell commands (`/bash`, `/pwsh`, `/cmd`) work the same on both.

### Photos

An incoming photo reaches Claude as the downloaded image path in the notification and Codex as an image
input of the turn; the caption is the text. An outgoing file is attached with the plugin's `tg_send_file`
(Claude, copied to the Hub's files directory first) or the Hub's `tg_send_file` tool (Codex); both land in
the topic of the session with the caption. One rule holds for both: any readable file may be attached
(symlinks resolved first) except the Hub's state files (the inbox is allowed) and secret-like files
(`.env*`, `.git`, `.codex`, `.claude`, `.aws`, `.ssh`).

### Polls

Claude's `AskUserQuestion` hook and Codex's `tg_ask_user` (or the app-server's native question request)
reach the same Hub handler, so the card is the same: question and options, numbered buttons, own words,
cancel, several questions one at a time, multiple selection with Done. A poll lives only inside the turn
that asked it; ending, stopping or switching closes it and its buttons are rejected.

### Delegation

The installed RAF delegation profile applies to both: Claude through its RAF skills and hooks, Codex
through the profile the Hub reads when it opens or resumes the thread (also in `plan` mode). The brief
holds goal, context, constraints, checks and the expected report; the engineer reviews the report
before it calls the task done; executors disabled in RAF stay unavailable. The full cycle with real
executors on Codex is not yet verified live.

### Background reports

A topic shell command remembers the provider that started it and its result is reported to that
provider only, once. A result that could not be delivered stays owed and is retried when its provider
is selected again; it never reruns the command, and an interrupted Codex report becomes diagnostic
context for the next owner turn.

### Reflection

When RAF reflection is on, each finished owner turn is reviewed once by the judge RAF selects (same
budget and fallback for both). On Claude the RAF Stop hook runs inside the session and wakes it with its
remark. On Codex the Hub runs the hook after the answer is queued and sends the remark as one automatic
correction turn, quoted as data, with no authority and no review of its own. A new owner message, `/stop`
or a switch cancels an obsolete review. A saved verdict is used again after a restart; a review that was
claimed and has no verdict is never paid twice. On Codex, a review whose judge died with no verdict tells
the owner once that the review produced nothing (not on `/stop`, a switch or a stale review). A correction turn that started and died (a lost
connection, a restart) is never run again, because its actions may have happened, and the owner is told
in the topic that the automatic correction was interrupted and not delivered.

### Restart and connection loss

- A message the engineer answered is not delivered again. One rule for both engineers decides a retry:
  a message the engine certainly did not read (Claude's transcript does not name it, no Codex checkpoint
  names it) stays in the inbox and is given again to the same engineer when its connection is back (a
  new Claude window, a Codex retry with growing pauses) or after a restart; one the engine may have read
  is never run again and the owner is told. It never goes to the other engineer.
- Messages still waiting in their quiet window when the Hub stops stay in the inbox for the next Hub.
- A turn the engineer took and did not finish is never run a second time. Codex keeps a checkpoint per
  message and tells the model the outcome is uncertain; Claude's window is its own process and finishes
  or loses its turn by itself.
- A message sent while the connection is down is delivered once when it is back: Claude restarts its
  session (`🚀 Starting the session…`), Codex reconnects to the same thread without a word.
- A Codex turn that fails shows `Chief engineer: <reason>`; a Claude window that closes in the middle of
  a turn shows the same notice (`the window was lost`). A stop, a cleanup or a mode change closes a window
  on purpose and says nothing. The answered state, the checkpoints and the thread id are stored and
  survive.

### Known differences and open defects

These are the places where code and contract disagree or the engineers differ, listed so that none is
silent.

1. Claude's review is owned by the RAF Stop hook inside the session (`reflect.py`), whose own `main()`
   swallows a crash of the judge. When it dies with no verdict the hook ends uncertain and the Hub is not
   told, so the owner gets no notice on Claude where Codex now gives one. Fixing it belongs to the RAF hook,
   not to the Hub.

Fixed in the Hub and covered by the engineer matrix on both engineers: the retry rule after a lost
connection, the notice for a Claude window lost in a turn, the shared attachment rule, one request for
a quiet window on Codex, and the notice for a Codex review with no verdict.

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
