# Operating the Agent Factory

For the owner and the people who run the machines. It says what to type and what you will see; the reasons are in
[deployment.md](deployment.md) (install, supervisor, processes), [database.md](database.md) (settings, retention,
notices) and [governance.md](governance.md). When something is wrong, go to [recovery.md](recovery.md), which has one
case for each symptom named there. Every command here is a `raf` command of this repository; each prints one JSON answer.

A machine is either the server (it has `~/.raf/factory/server.json` and runs the API and the Control Worker besides the
worker) or a plain worker machine (it runs only the worker). The files of a machine are under `~/.raf/factory`, the
releases under it.

## Installing

**The server, once.** On the machine that will be the server, with the secrets folder prepared as in `deployment.md`
(Install):

`raf factory install --server --secrets-dir 'C:\af\secrets'`

The path is an example; it must be absolute. The command installs the release, marks the machine as the server, sets the
autostart (a Scheduled Task `RigFactoryExecutor` at logon; `--no-autostart` leaves it off) and then creates the first owner
and this machine as the first worker.

- **The owner's name is asked.** On a terminal, when the server has no owner yet, you are asked for the name; an empty line
  takes the account name offered. A name is 1 to 64 letters, digits, spaces, `.`, `_` or `-`; a bad name is asked again,
  three times at most. With no terminal the account name is used without asking. `--owner-name 'Alex'` answers it in
  advance, `--telegram-user-id 123456789` adds the Telegram id (digits only). A server that already has an owner keeps it and
  asks nothing.
- **The owner token is shown once**, in `provisioning.owner.token` of the answer. Copy it into a password manager at once;
  the install shows it no second time (repeating it makes no second owner and prints no second token). If it is lost, the
  server issues a new one: `raf factory owner token` below.
- If the database is not up yet, the install still succeeds with `provisioning.status` `pending`; the supervisor finishes
  the setup when PostgreSQL answers and keeps the token for `raf factory status` to show once (below).

**A lost owner token.** On the server machine only, issue a new owner token:

`raf factory owner token`

It first shows which owner tokens it will revoke (how many, and when each was created; never a secret) and asks you to type
the owner's name on the server. This is the second press of this operation (the owner's decision of 1 Dec): a wrong name
changes nothing, with no terminal it refuses and changes nothing, and no flag skips the question.

The answer has `token`, shown once, and `revoked`, the number of owner tokens it switched off (all of the owner's live tokens
are revoked first, so anything that used one has to be given the new token). It writes one audit row and raises one owner
notice (`owner_token_issued`) each time it runs. Another machine, a machine with no installed release, and a database that
is not up are refused with the reason and change nothing (recovery.md, "The owner token was not seen").

**Another machine.** On the server, give the machine a name and get its join code:

`raf factory machine add 'berlin-pc'`

The answer has `code`, shown once, and `expiresAt`: the code is good for one hour and for one join. On the new machine, first
write its `worker.json` (API address, machine name, credentials; `deployment.md`, "Setting up the server and joining
machines"), then:

`raf factory install --join`

The code is a secret and is not an argument: the command asks for it with hidden input, or reads the first line of standard
input when there is no terminal (`raf factory install --join < code.txt`). `--join` followed by the code still works, with a
warning that the code now stays in the shell history. The worker token goes to the Windows credential store and nowhere
else. Repeating the command on a machine that already joined changes nothing.

`raf factory install --rollback` returns the machine to the previous release and changes nothing else.

## Start, stop, status, diagnose

`raf factory start` starts the processes of the machine (on a server: the API, then the Control Worker, then the worker)
and leaves the supervisor running beside them. A process that is already alive is left alone, so a second start is harmless.
It also brings back anything a stop took down.

`raf factory stop` ends the supervisor first, then the worker, the Control Worker and the API, each by a stop file and, only
when it does not end within 10 seconds, by a kill. **Running agents are left alone**; `raf factory stop --kill-agents` also
kills them, after announcing which ones. A stop that cannot confirm that a process ended is an error that names the
process.

`raf factory status` shows, among others:

- `role`: `server`, `worker`, or `invalid` (a refused `server.json`, with `server.problem`);
- `executor`, and on a server `api` and `control`: running, pid, commit, start time;
- `supervisor.phase`: `starting`, `running`, `waiting-dependencies` (`supervisor.waiting` names `docker`, `postgres` or
  `temporal`), `stopped`, `gave-up`, `dependencies-unavailable`, or `lost` (the supervisor died without ending; a start
  brings it back); `supervisor.gaveUp` lists the processes it stopped trying;
- `setup`: `pending` while a server setup waits for the database, `supervisor` (`pending`, `done`, `failed`, `gave-up`),
  `error`, and `ownerToken`, **the pending owner token, shown once** when the supervisor made the owner while nobody was at
  the keyboard (the status takes it out of the credential store as it shows it);
- `release` (`commit`, `previous`, `intact`), `autostart` (`enabled`, `disabled`, `unsupported`), `executions`, and
  `restartNeeded`, true when a running process still runs an older release than the installed one.

`raf factory diagnose` checks the paths, Node (24 or newer), Git, free disk, the clock and, on a server, that `server.json` is
valid and the two secret files exist (only that they exist). It writes the report under the factory folder and returns its
path in `report`; a check with `ok` false names what to fix.

## Autostart and the supervisor

Installing turns autostart on: at logon the Scheduled Task runs `raf factory start`, which starts the processes and the
supervisor. The supervisor looks every 5 seconds and starts again what is not running, unless its stop file is there (a
stopped process stays stopped).

- **Waiting for Docker.** On a server nothing is started until `docker info` answers and the PostgreSQL and Temporal
  containers are `healthy`. It looks again after 2 s, then 4, 8, 16 and every 30 s, for at most 30 minutes. After that it
  ends with the phase `dependencies-unavailable`.
- **Giving up.** A process that fails to start, or ends within two minutes of starting, counts as a failure. The restart
  waits 5 s, then 10, 20 and 40 s; the fifth failure in a row ends the tries for that process (`supervisor.gaveUp`). When
  every process of the machine is given up, the supervisor ends with the phase `gave-up`. Nothing starts a given-up process
  again until `raf factory start`. A process that ran two minutes before it ended starts the count again.
- **The owner is told once.** On the server, when the supervisor gives up on a process, it opens one
  `infrastructure_unavailable` notice (key `infrastructure_unavailable:factory-supervisor`) through the factory's own notice
  table, so it reaches the owner like the other notices. It is sent once per give-up: a second process given up on in the
  same outage adds nothing, and `raf factory status` never sends it. A database that does not answer is asked again after
  2 s, then 4, 8, 16 and every 30 s, for at most 30 minutes; when every process is given up on, the supervisor waits for
  that before it ends. A new supervisor (`raf factory start`) resolves the notice at its first look, since every count starts
  at zero. A machine that is not the server has no database to write to, and a wait for dependencies that ran out
  (`dependencies-unavailable`) has no notice either (the database is the thing missing): both show only in
  `raf factory status`. Look at it after a restart of the machine.

## After a reboot with nobody at the PC

The factory's task above starts the factory at logon. For a reboot with nobody there (a Windows update, a power cut, a remote
reboot) the PC also has to sign in by itself, lock, and bring the Claude sessions back; that is the station
([station-autostart-design.md](../superpowers/specs/station-autostart-design.md)). The owner sets it up once at the PC with
`raf station setup-autologon` (one UAC prompt, the password typed into Autologon's own window; `--undo` takes it back) and
`raf station allow-channel` (one UAC prompt; approves the Telegram channel in Claude Code's managed settings, so a session starts
without the development-channels warning dialog; `--undo` takes it back), and
`raf station status` shows autologon, the channel approval, the tasks, the last lock decision and the last restore. `raf station checklist ru` prints the
owner's steps in Russian. After a reboot:

- **The screen is locked** within seconds of the sign-in (`lastLock`); unlock it with the PIN. A manual sign-in later in the same
  boot is not locked again.
- **The factory** comes back by its own task and supervisor (above); look at `raf factory status` once.
- **The sessions** that the reboot cut short are reopened by `raf session restore` (a task at logon, once per boot), newest first, up
  to `restoreMax` (6), each with one Telegram notice. `raf session restore --dry-run` shows what it would reopen and why the others
  are left; a session ended with `raf session stop` is not reopened. `~/.raf/station/config.json` holds the settings.

## What the Control Worker needs

The Control Worker starts only when every setting it needs is in the `settings` table, and it names all that are missing at
once and exits with 2. No `raf` command writes settings; each is a row with a value and the source below.

| Settings | Where the value comes from |
|---|---|
| `act.<Activity>.S` and `.Q` (and the other timeout kinds an activity has), `liveness.intervalSeconds`, `liveness.silenceSeconds`, `stop.orderSeconds`, `chiefEngineer.maxSeconds` | Measured (the measurement runs of phase 4); no defaults, because a guessed timeout is a defect |
| `chiefEngineer.model`, `attempt.max`, `rework.maxRounds`, `autoFix.max`, the `retention.*` periods, `artifacts.root` | The owner's decisions (model Opus 5.5; 5 attempts, 5 rework rounds, 2 automatic fixes; retention below; `artifacts.root` is the factory's folder on the server) |
| `artifacts.maxBytes` | The owner's decision (1 Dec): 256 MiB (268435456), the size limit of one artifact, recorded by the measurement harness with source `owner:2026-12-01`. Basis: 672 Claude agent transcripts on this machine, median 1.5 MB, p95 22 MB, max 82 MB. The route has no built-in default: while the setting is unset the upload routes store nothing (`503 unavailable`) and a machine's UploadResults blocks the run (temporal.md) |
| `relay.*`, `history.maxEntryBytes`, and the bound of a local activity | Derived or defaulted in code from other numbers (the relay retry numbers, 8 attempts; a local activity's `S` must stay below the workflow task timeout, which a check enforces; the `S` of a `loop` step is not bound by it and comes from the live samples) |

The chief engineer needs the selected provider's machine configuration in `<factory root>/worker.json`.
Claude uses a `claude` block whose `allowedModels` lists `chiefEngineer.model`. Codex uses a separate `chiefEngineerCodex` block
with absolute `codexPath`, `rigPath`, `modelsCachePath`, and explicit `model` and `allowedModels` (see deployment.md).
`raf engineer [claude|codex]` controls the shared owner selection; started executions retain their recorded provider and model.
Set `chiefEngineer.claudeAgentId` and `chiefEngineer.codexAgentId` to the owner's explicit matching-adapter agent records.
The old `chiefEngineer.agentId` is a fallback only for a matching adapter, never a request to find another eligible agent.
Each principal still needs the ordinary enabled, quota, budget, rights suspension and matching online worker-adapter checks.
Switching selects the corresponding principal for new runs and block handling; existing runs keep their original agent ID.
Without a valid selected configuration the Control Worker does not start.

## Retention and cleanup

Logs are kept 30 days, artifacts (results) 90 days, execution folders of runs 7 days, and the check runs once an hour:
`retention.logSeconds` 2592000, `retention.artifactSeconds` 7776000, `retention.executionSeconds` 604800 and
`retention.sweepSeconds` 3600. A kind whose key is unset is skipped, and the sweep names the key; with no sweep period no
sweep runs. Only files go: the rows in the database stay (an artifact row keeps its key and checksum, marked removed).

The sweep takes only an artifact that is confirmed and whose task is in a final state, and the folder of a run that ended
and whose task has no live run; the folder of a running or unclear run is never touched, and each machine decides on its
own folder by its own end record. **A worktree with unpublished changes is never removed**, by no command and no force:
the cleanup of a closed task leaves it (`kept`) and the owner is told with the notice `cleanup_stuck`. The history of
decisions and events stays for good.

## Emergency stop and notices

Four ways end work, from the least to the most drastic:

- **One agent.** A critical security or data-loss event suspends the agent by itself: its grants end, its tokens are
  revoked, one `stop_run` order kills each live run, and the owner gets the notice `critical_reaction`. The owner restores
  the agent later; a restore revives no grant.
- **Everything.** `POST /system/stop-all` with the owner token (two presses: the first call answers `409
  confirmation_required`, the second repeats it with the confirmation, api.md "Second press") suspends every agent with a
  run or a grant with the reason `owner_stop` and ends every run, with no need for Temporal, the client or a model. The
  owner gets the notice `stop_all`. The PC button of the same operation is in the design (modules.md) and is not built.
- **A machine that does not answer.** A `stop_run` order goes to the machine at once through Temporal and again in the
  worker's heartbeat answer; when the worker has not confirmed within `stop.orderSeconds`, the Control Worker writes the
  runner's stop request file itself and the runner ends the run, for a run on its own machine only. A run on another
  machine is never bypassed: its order stays open and that machine carries it out at its next heartbeat. A machine that is
  unreachable keeps its runs alive until then or until their time limit, with no new right and no outward action
  (recovery.md, "A stop order is not confirmed").
- **The host.** `raf factory stop --kill-agents` on that machine.

Other notices the owner sees: `worker_offline` (a silent machine), `infrastructure_unavailable` (also a broken chief engineer
adapter, governance.md G19), `retry_limit_exceeded`, `cleanup_stuck`, `engineer_decision`, `backup_failed`. One outage
gives one notice.

## The Codex budget guard

Codex runs started by `features/codex/tools/codex-run.py` obey the owner's usage rule: no more than 10 points of the weekly
limit in one local day and no more than 70 percent of the weekly window. `start` and `reply` read the usage from Codex's own
session logs and refuse with exit code 3 and no job when either cap is reached; with `--json` the error is `budget_refused`
with the reason `daily_cap`, `weekly_cap` or `unreadable`. It fails closed: usage that cannot be read always refuses.
Running jobs are never stopped by it.

`python features/codex/tools/codex-run.py budget` prints the numbers (`--json` for a machine reading).
`python features/codex/tools/codex-run.py budget --refresh` makes one tiny Codex call to get a fresh reading, for the case
where the window was reset outside Codex and the reading is stale; it costs real usage, so it refuses a second refresh
within 10 minutes.
