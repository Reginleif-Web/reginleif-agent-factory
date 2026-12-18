# Deployment of the Agent Factory database

How the PostgreSQL server of the factory is installed, started and stopped on the owner's Windows machine. The design
is in `database.md`; recovery is in `recovery.md`. All commands are Windows PowerShell 5.1 (no `&&`; one command per
line, run them one after the other). How to read them:

- Every command runs from the repository root, in one PowerShell window, and can be pasted as it stands once the
  placeholders below are filled in. `node factory/...` and `docker compose ... -f factory/deploy/compose.yml` need the
  root because the paths are relative to it.
- The package scripts run from the root too, as `npm --prefix factory run` followed by the script name, `--` and its
  arguments; `npm --prefix` makes npm work inside `factory/`, so no `cd` is needed. The script then runs with `factory/` as its working
  directory, so a path given to it must be absolute.
- A placeholder in angle brackets is written once, into a PowerShell variable, as a quoted string: replace the whole
  `<...>` with the value and keep the single quotes, which also make a path with spaces safe. Paths are absolute and
  outside the repository. The variables live as long as the window does:

  `$secrets = '<secrets dir>'` (the secrets directory of Install step 2)

  `$backups = '<backups dir>'` (the directory that holds the backups)

  `$project = '<project>'` (the project name of the server to dump: `agent-factory`, or the restored project after a
  switch-over; used by the backup command only)

  `$old = '<old deploy copy dir>'` (a directory that does not exist yet, outside the repository: "Upgrade of a running
  stack" copies the deploy files of the running revision into it)

  `$proveVolume = { param($p) $n = $p + '_pgdata'; $all = docker volume ls -q --filter "name=$n"; if ($LASTEXITCODE -ne 0) { throw "refusing: docker could not list volumes, $n is unchecked" }; if (@($all) -contains $n) { $j = docker volume inspect --format '{{json .Labels}}' $n; if ($LASTEXITCODE -ne 0) { throw "refusing: docker could not inspect volume $n" }; $l = $j | ConvertFrom-Json; if ($null -eq $l -or $l.'com.docker.compose.project' -ne $p -or $l.'com.docker.compose.volume' -ne 'pgdata') { throw "refusing: volume $n is not made by compose project $p" } }; $global:LASTEXITCODE = 0 }`

  The proof that a data volume is the stack's own (the same line is in `recovery.md`). A volume is absent only when
  Docker answered the listing successfully and the name is not in it (the command after it makes it); any other
  failure of Docker (a daemon that does not answer, a failed inspect) stops the line with `refusing`, never counts as
  absent. A volume of that name that compose of that project did not make (another project's, one
  made by hand, one without compose labels) stops the line with `refusing`, before anything mounts, copies or removes it:
  `up -d` would adopt such a volume as the database, and a removal would delete someone else's data. Every command below
  that brings the stack up, mounts the data volume or removes it starts with `& $proveVolume 'agent-factory'` (the
  project of that command) on the same line, followed by `;` and the command: a line pasted on its own stops only
  itself, so a proof on an earlier line would not stop the command after it.

  `$protectedDir = { param($d) $null = node factory/deploy/setup-secrets.ts --check-access $d; if ($LASTEXITCODE -ne 0) { throw "refusing: $d is not a protected directory" }; $global:LASTEXITCODE = 0 }`

  The proof that a directory that will hold a copy of the database (a backups directory, the volume copy of
  `recovery.md`) is protected like the secrets directory (the same line is in `recovery.md`). It runs
  `setup-secrets.ts --check-access`, which judges only the access of the directory, with the same rule as the secrets
  check and without asking for secret files, which a directory of copies does not have. It stops with `refusing`
  (after the findings the check printed) when the directory does not exist, is not a directory, or is open to anyone but
  the current user, SYSTEM and Administrators.

- A command line that is wrong (an unknown or repeated option, a missing value or directory, options that exclude each
  other) is refused before the command does anything: it prints the reason and a `usage:` line and exits 2. Exit 1 is
  always a finding or a failure of the work itself.

- An optional argument is a separate command, never an `[optional]` part of one.

Every command in this document was executed as written on a scratch project (its own random project name, its own
secrets directory, a free loopback port in place of 55432), except `restore.ts` against the real stack and the real
switch-over, which were checked against the code only. The upgrade, its rollback and the way out of a restart loop are
executed by `factory/tests/upgrade-rehearsal.test.ts` on a stack started from the revision before the marker (`a8c628a`),
the same commands taken from this text; only `git pull --ff-only` is replaced there by a copy of the current
`factory/deploy` files (the rehearsal has no remote), and the project name by the scratch one.

## Threat model of these tools

A process of the same Windows user is undefended in version one (`security.md` T8). The tools defend against mistakes,
crashes, kills, stale state, wrong targets and concurrency between our own runs, not against an active adversary that
holds the owner's rights and races our operations: such a process can read the secrets directory, swap a file between
a check and its use, or replace a directory under a running command. Where a code comment names a residual race, it
points to T8.

## What runs

One container from `pgvector/pgvector:0.8.7-pg16-bookworm` (pinned by digest in `factory/deploy/compose.yml`), PostgreSQL
16.16 with pgvector 0.8.7. Compose project name `agent-factory`, so the container is `agent-factory-postgres-1`, the
data volume `agent-factory_pgdata` and the network `agent-factory_default`. The server listens on `127.0.0.1:55432`
only (`AF_PG_PORT` changes the port). Restart policy `unless-stopped`. Idle memory of the running container: about
50 MiB.

Next to it the same compose file holds the Temporal services, started separately (see "Temporal server"): the
one-shot schema step `temporal-setup` and the server `temporal` (`temporalio/server`, pinned by digest, published on
`127.0.0.1:7233` only), and the web UI `temporal-ui`, which belongs to the compose profile `ui` and does not start unless
that profile is asked for. Loopback is not a credential: the Temporal frontend and the UI have no authentication, so any
process of the same Windows user can use them (`security.md` D13, D4, T8); only the TLS proxy checks an identity.

Nothing else on the machine is touched: the stack neither uses nor removes other containers, volumes or networks.

## Install

1. Install the node dependencies once, from the repository root: `npm --prefix factory install` (no runtime packages,
   only the TypeScript checker). Node 24 or newer runs the TypeScript files directly.
2. Make the secrets directory. It holds one file per account (`af_bootstrap`, `af_migrator`, `af_api`, `af_control`,
   `af_backup`, `af_reader`, `af_temporal`), each a random 43-character password. Existing files are never overwritten, so the
   command is safe to repeat:

   `node factory/deploy/setup-secrets.ts $secrets`

   An existing file that is empty or does not hold a valid password (only `A-Z a-z 0-9 _ -`, as the command writes
   them) is never reported as kept and never overwritten: the command, also with `--check`, refuses, names the file and
   exits 1. The safe recovery is to remove that one file and run the command again, which makes a new password for that
   account only. If the account already exists in a database, its stored password must then be changed to match; on a
   fresh install nothing else is needed.

   Access is limited to the current Windows user, SYSTEM and Administrators with `icacls`, and the result is read back
   by SID (so a localized system does not matter): the directory and every secret file must hold exactly those three
   and no other entry. A directory that already holds secrets is never restricted silently: when its access is wider,
   the command refuses, names the entry and changes nothing. To verify an existing directory without writing anything:

   `node factory/deploy/setup-secrets.ts --check $secrets`

   It prints `secrets ready` and exits 0 only when the directory holds all seven valid secret files, their access is
   exactly those three holders, and the place cannot be committed; otherwise it lists the problems and exits 1 (2 on a
   usage error).

   Back these files up apart from the database backup (see "Not covered"): without them a restored database cannot be
   reached by anyone but the bootstrap role of a scratch server.
3. Start the database (the Temporal services are started afterwards, see "Temporal server"):

   `$env:AF_SECRETS_DIR = $secrets; & $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d postgres`

   The first start creates the roles and the `agent_factory` database (`factory/deploy/postgres/init/10-roles.sh`) and the
   role and databases of Temporal (`20-temporal.sh`, see "Adding Temporal to an existing installation"). The
   server restarts once at the end of init, so for a minute the container reports `starting`. Wait for it, by running
   this line again until it prints `healthy` (if the container stops instead, see "A start that refuses"):

   `docker inspect --format '{{.State.Health.Status}}' agent-factory-postgres-1`

   It must print `healthy` before the first connection or backup. Running the start command again on a running stack
   changes nothing only while `factory/deploy/compose.yml` is unchanged since that stack was made: after an update of the
   repository compose recreates the container from the new file, and a database made by an older revision is refused by
   the new start wrapper (a restart loop). On a stack that already holds data, never run this line after an update: follow
   "Upgrade of a running stack". The port 55432 on `127.0.0.1` is the default; to use another one set it before the start line and
   keep it set for every later `docker compose` line of this window, otherwise compose recreates the container on
   55432:

   `$env:AF_PG_PORT = '55433'`

## Migrations

The tables come from the numbered files `factory/db/migrations/0001_core.sql` to `0010_control_registry_grants.sql`
(`modules.md` lists what each adds). They are applied by one command, after the stack is healthy. It connects as
`af_migrator` with the password in the secrets directory and uses the port `AF_PG_PORT` (default 55432), so the same
two variables as for compose must be set:

`$env:AF_SECRETS_DIR = $secrets; node factory/db/migrate.ts`

It takes no flags (a flag is a usage error, exit 2). It prints `applied <name>` for each file it applies and nothing
for a file already applied, so running it again on an up-to-date database changes nothing. Any other failure exits 1.
Under an advisory lock it creates `public.af_migrations` (number, name, sha256, applied_at) and checks the files
against it before applying anything: the numbers must have no gap, and an applied file that was edited, is missing or
was renamed stops the command. Each file runs in its own transaction, so a failed file leaves the database as it was
after the previous one. Migrations go forward only; there are no down files, so a mistake is corrected by a new file.
The `pgvector` extension is not created by a migration: `af_bootstrap` creates it at init, and migration 0006 creates
`pg_trgm`.

## Starting the API

The API is one process, `factory/api/main.ts`. It needs the stack healthy and the migrations applied. From `factory/`:

`$env:AF_SECRETS_DIR = $secrets; npm run start`

The same from the repository root: `$env:AF_SECRETS_DIR = $secrets; node factory/api/main.ts`. On a machine that Rig runs as the server
the API is started by `raf factory start` ("Server processes on this machine" below), not by hand. It connects as `af_api`
with the password from the file `af_api` in `AF_SECRETS_DIR` (never from an environment variable), checks the
database, and prints `af-api ready` with the address when it listens. A wrong password or a missing database ends it
with exit 1; a bad setting is exit 2.

| Setting | Default | Meaning |
|---|---|---|
| `AF_SECRETS_DIR` | none, required | directory of the password files |
| `AF_PG_PORT` | 55432 | PostgreSQL port, as for compose |
| `AF_PG_DATABASE` | `agent_factory` | database name |
| `AF_API_HOST` | `127.0.0.1` | only `127.0.0.1` or `localhost` is accepted |
| `AF_API_PORT` | 8787 | listening port (chosen next to PostgreSQL 55432 and the embedder 8088); 0 takes a free one |
| `AF_EMBEDDER_URL` | unset | embedder address, for example `http://127.0.0.1:8088`; unset means search stays degraded and no re-embedding loop runs |
| `AF_EMBEDDER_TARGET_VERSION` | the setting `registry.embeddingModel` | model version the loop embeds toward |
| `AF_REEMBED_BATCH` | 16 | records per embedder request |
| `AF_REEMBED_INTERVAL_MS` | 60000 | pause between passes |
| `AF_API_STOP_TIMEOUT_MS` | 10000 | longest time a stop may take; after it the process ends with exit 1 |
| `AF_BACKUPS_DIR` | unset | the backups directory (`$backups`, the one `backup.ts --target` writes to); an existing absolute directory, else exit 2. The emergency erase writes `af-erasures.json` there before it reports an erasure done (`history.md` "Erasure file"); unset means that route answers `503` and erases nothing |

Cleartext is served on loopback only. Any other address in `AF_API_HOST` is refused with exit 2, because the API itself
never speaks TLS: a client on another machine reaches it through the TLS proxy ("TLS proxy" below), which is the only
process that listens on an external address (`security.md` T25; `api.md` "Authentication"; `client.md` "Network").

Stop: Ctrl+C (SIGINT) or SIGTERM. The server stops taking requests, finishes the running ones, stops the re-embedding
loop and closes the database pool, then exits 0. Windows cannot deliver SIGTERM to a process, so a supervisor that
starts it with an IPC channel sends the message `af-api-stop` instead, with the same effect. Given the argument
`--factory-root` and the factory root of the machine (an absolute path; Rig always gives it) the process also looks every second for the file `<root>/api.stop` and stops as above when it
appears: the stop contract of the worker's `executor.stop`, the only stop that reaches a process Rig started detached.

## Starting the Control Worker

The Control Worker is the second server process, `factory/control/main.ts`, on the host like the API (neither is a compose
service, so no container holds the passwords of `af_api` or `af_control`; `factory/tests/control-main-deploy.test.ts`).
It needs the stack healthy, the migrations applied, the Temporal server up and the namespace registered. From the repository
root: `$env:AF_SECRETS_DIR = $secrets; node factory/control/main.ts --factory-root $root --release-dir $release` (on a server machine
Rig starts it, "Server processes on this machine" below). The two arguments are the ones the worker is started with, both absolute
and both required: `$root` is the factory root of this machine (`~/.raf/factory`) and `$release` the release folder the process
runs from. It connects as `af_control` with the password from the file
`af_control` in `AF_SECRETS_DIR` (never from an environment variable), and to Temporal on `127.0.0.1` in plaintext (`security.md`
D6).

One process runs four things: the Temporal Worker of queue `control` (workflows and local activities), the outbox relay, the loop
over the BLOCKED tasks of the chief engineer, and the Schedule `machine-liveness` (created or updated at the start). They are one
unit: when any of them ends or fails, the others are stopped and the process exits 1, so a supervisor restarts it whole. It prints
`af-control ready` when all run.

It refuses to start, exit 2, naming every problem at once, when a setting of the database is unset or invalid: the `act.*`
timeouts (measured in package 11, no defaults), the liveness and lifecycle loop bounds, the `relay.*` values that are set, and
`stop.orderSeconds` (the wait for the worker's confirmation of a `stop_run` order before the control component ends the run itself).
It refuses in the same pass when the selected chief engineer cannot be wired: `chiefEngineer.maxSeconds` must be a positive
number, `<root>/worker.json` must be valid, and the selected provider must have an explicit allowed model. Claude reads
`chiefEngineer.model` from the database and `claude.allowedModels` from the machine. Native Codex reads its model and allowlist
from the separate `chiefEngineerCodex` machine block; a Claude model is never mapped to a Codex model.

The owner selects Claude or Codex with `raf engineer [claude|codex]`; the shared selection is
`<RAF data root>/chief-engineer.json`, beside the factory root. An absent file means Claude, an invalid file refuses a new run.
Each new execution reads the selection and writes its provider/model binding before launch. Started executions keep that binding,
including after a switch or Control Worker restart; legacy execution specs without bindings belong to Claude. The same role schemas
and decision checks apply to both providers. Their empty working folders are under `worktreesRoot/chief-engineer/`.

The owner assigns provider-specific database settings `chiefEngineer.claudeAgentId` and `chiefEngineer.codexAgentId`.
Each must name an explicitly assigned agent whose `adapterType` matches the selected provider. The legacy `chiefEngineer.agentId`
is accepted only when no provider-specific assignment exists and its adapter matches. No other agent is selected automatically.
The principal must pass the existing enabled, quota, budget, rights suspension and matching online worker-adapter gates;
configure both provider principals and their worker availability before expecting both switch directions to run. The native decision
adapter does not advertise a new coding-worker capability. Block-handler availability uses the same selected principal.
Existing runs retain `task_runs.agent_id` and their provider binding even when assignments or the selected provider change;
the provider is pinned from the principal snapshot before launch, so a concurrent selection change cannot change that identity.

For native Codex the owner configures `chiefEngineerCodex` in `worker.json`: absolute `codexPath` (the native executable), `rigPath`
(the RAF executable), `modelsCachePath` (the owner's installed model cache), `allowedModels`, and `model`. The decision adapter
uses `codex exec --ignore-user-config --ephemeral` with the owner's existing native authentication, a read-only sandbox, and
an isolated no-tools configuration. It derives the selected model's metadata from the installed cache, removes shell, patch,
REPL and search capabilities, and disables tool features, plugins, MCP, plan and user-input tools. It has no repository and does
not enter the coding-job adapter; that adapter's private repository and single-job constraints are unchanged. Only the audited
CLI version 0.172.0 is accepted; a CLI update needs a fresh tool audit. Native managed safety requirements remain in effect.

An adapter that
cannot run is told to the owner: the first start the adapter refuses for a reason that repeating will not change (its environment
checks fail, a path or the model is not accepted) opens one `infrastructure_unavailable` notice, dedup key
`infrastructure_unavailable:chief-engineer-adapter`, and the first start that works resolves it; the run stays `starting` and is
started again, so a refusal that lasts makes one run row, not one per round. An engineer that is only away (a limit, an outage,
suspended) stays silent (`governance.md` G13); the notice for a broken adapter is the owner's decision of 1 Dec (`governance.md` G19).

| Setting | Default | Meaning |
|---|---|---|
| `AF_SECRETS_DIR` | none, required | directory of the password files |
| `AF_PG_PORT`, `AF_PG_DATABASE` | 55432, `agent_factory` | as for the API |
| `AF_TEMPORAL_HOST` | `127.0.0.1` | only `127.0.0.1` or `localhost` is accepted |
| `AF_TEMPORAL_PORT` | 7233 | the published port of the Temporal frontend, as for compose |
| `AF_TEMPORAL_NAMESPACE` | `default` | the namespace the application registered |
| `AF_CONTROL_STOP_TIMEOUT_MS` | 10000 | longest time a stop may take; after it the process ends with exit 1 |

There is no variable for the factory root: the argument `--factory-root` is its only source (a variable `AF_FACTORY_ROOT` is
refused with exit 2, so two sources cannot disagree). Its `executions` folder is where a `stop_run` order that the worker did not
answer is carried out through the runner's stop-request file, for runs of this machine only (the `machineId` of its `worker.json`
is compared with the machine of the run's worker; a run of another machine is left to that machine's heartbeat); its `worker.json` is the machine file of the chief engineer's
adapter; `<root>/control.stop` is the stop request.

Stop: Ctrl+C (SIGINT), SIGTERM, on Windows the IPC message `af-control-stop`, or the file `<root>/control.stop` (looked for every
second; the contract of the worker's `executor.stop`): the Worker finishes its running tasks, the loops end, the connections
close, exit 0. Not wired in this process yet: the `cleanup` order (such a row fails and the owner is told after
`relay.maxAttempts`).

## Server processes on this machine

The server parts of Rig are optional (`architecture.md` anti-goals): a machine is the server when the file
`~/.raf/factory/server.json` exists, and only then do `raf factory start|stop|status|diagnose` also handle the API and the Control
Worker. Without the file a machine starts only the worker and the commands print what they always did.

**Marking the machine.** Nobody writes the file by hand: `raf factory install --server --secrets-dir <absolute path of $secrets>
[--env AF_NAME=value ...]` writes it, with the secrets folder and any `AF_*` setting of the two tables above (the flag `--env`
repeats). The mark is checked before anything is installed, by the parser the start uses, so a refused one (no secrets folder, a
relative path, a name that carries a secret, `AF_FACTORY_ROOT`, an empty value) is the error `factory-server` naming the field
and the rule, and leaves the machine as it was; a failed install writes no mark. `--server` on a machine that is already a
server (or already installed) upgrades it in place: the secrets folder and the settings it does not name are kept, the ones it
names replace the old (`--env` replaces the whole `env`), and the answer says `server: written` or `unchanged`. `--no-server`
removes the mark (`removed`, or `absent`); the API and the Control Worker that still run are stopped by `raf factory stop`, which
finds them by their identity files. An install with neither flag leaves the file alone. `--secrets-dir` and `--env` need
`--server`; `--server` and `--no-server`, or either with `--rollback`, are usage errors.

`server.json` holds facts of the machine and no secret: `{ "secretsDir": "<absolute path of $secrets>", "env": { "AF_PG_PORT": "55432" } }`.
`secretsDir` is required and becomes `AF_SECRETS_DIR` of the two processes; `env` is optional and holds the `AF_*` settings of the
two tables above that differ from their defaults, as text. A name that is not `AF_` plus capitals and digits, a name that carries
a secret (`PASSWORD`, `SECRET`, `TOKEN`, `KEY`, `PASSFILE`, `CERT`), `AF_FACTORY_ROOT` and an unknown field are refused, and a file
that is not valid starts nothing, not even the worker. The passwords stay in the files of `secretsDir`: the processes read their own
(`af_api`, `af_control`), Rig only checks in `diagnose` that the two files exist.

- `raf factory start` starts the API, then the Control Worker, then the worker, from the release of `current.json`: the same
  folder, the same checks, and for each its own identity file (`api.json`, `control.json`, `executor.json`: pid, creation time,
  commit, start time) and the last bytes of its stderr (`<name>.stderr`). A process already alive is left alone, so a second start is
  harmless. The API gets `--factory-root`, the Control Worker and the worker `--release-dir` and `--factory-root`, all from the one
  layout of Rig. If one fails to start the command reports it and the ones started before it keep running.
- `raf factory stop` first ends the supervisor (`supervisor.stop`, below), then writes `executor.stop`, `control.stop`, `api.stop` in that order and waits up to 10 s for each process to end
  by itself before it kills that process's tree by pid and creation time; running agents are left alone unless `--kill-agents`.
  It also stops an API or Control Worker that is still running after `server.json` was removed.
- `raf factory status` shows the machine's `role` (`worker`, `server`, or `invalid` for a file that is refused), adds `api` and
  `control` (running, pid, commit, start time) beside `executor`, the `supervisor` ("Supervisor" below) and, on a server or where a
  setup is pending, `setup` (`pending`, `supervisor`, `error` and `ownerToken`, shown once: "A pending setup" below); `restartNeeded` is true
  when any running process runs an older release than `current.json`. An invalid `server.json` shows as `server.problem`.
- `raf factory diagnose` adds the check `server`: valid file, secret files present.
- Autostart is still the one Scheduled Task (Linux: the one systemd user unit) that runs `raf factory start` at logon. `start` now
  also leaves the supervisor running, which is what brings a process back that did not start (the Docker stack was not up yet at
  logon) or ended later.
- **A reboot with nobody at the PC** (the owner's decision of 3 Dec) is the station's job, not the factory's:
  [station-autostart-design.md](../superpowers/specs/station-autostart-design.md). Windows signs in by itself (Sysinternals Autologon,
  set up once by `raf station setup-autologon`), `raf station lock-at-boot` locks the screen at once, and `raf session restore` reopens
  the Claude sessions the reboot cut short. The factory's Scheduled Task stays the one above; `raf station install` and `raf station
  status` only report it and register no second factory task. A server that is also the owner's station therefore runs
  `raf factory install` once (the factory's task) and `raf station setup-autologon` once (the station's two tasks, the sign-in).

### Setting up the server and joining machines

The owner's decision of 1 Dec; the API side is in [api.md](api.md) "Joining a machine". Until then nothing created the first owner or
a worker row, so no token could be issued. Three commands do it, none of them with a secret typed or stored by hand:

- **The server.** `raf factory install --server --secrets-dir <absolute path of $secrets> [--owner-name <name>] [--telegram-user-id <id>]`
  marks the machine (above) and then runs the release's `factory/deploy/provision.ts` with the settings of `server.json`, as the API's own
  database account. It creates the owner row and its `owner` token, and this machine as the first worker with its `worker` token, and answers
  with `provisioning`: `status` (`done`, or `pending` when the database is not up or not migrated yet, see "A pending setup" below), the
  owner (`name`, `created`, and `token`, the owner token, **shown once, on this answer only**) and the worker (`id`, `tokenStored`).
  **The owner's name is asked.** Without `--owner-name`, a server that has no owner yet asks for it on a terminal, with the account name
  of whoever runs the command as the default (an empty line takes it; an invalid name is asked again, three times at most); with no
  terminal it takes the account name without asking. A server that already has an owner keeps it and asks nothing (Rig asks the
  database first with `provision.ts owner-exists`; with the database down it cannot know and asks, so a reinstall of an existing
  server with the database stopped may ask once). A name given or typed is checked by the database's rule before anything is written;
  a name is 1 to 64 letters, digits, spaces, `.`, `_` or `-`. The worker token goes to the Windows credential store the
  worker reads (`worker-token`, from the `credentials` block of `worker.json`; the default prefix when the file is not there yet) and
  nowhere else. A certificate in that store (`worker-certificate`) has its id recorded on the row. Repeating the command creates no
  second owner or row and prints no second owner token; a machine whose store lost the worker token gets a new token on the same row.
  The worker's first registration (`POST /workers/register`) binds its machine id to the row.
- **Adding a machine.** On the server, `raf factory machine add <name>` creates a worker row with no machine (`disabled`) and prints
  `code`, a join code, **shown once**, with `expiresAt`: it is valid for one hour and good once, and only its hash is stored. The same
  name again gives the same row a new code and ends the old one; the name of a machine that has joined is refused (`machine_exists`).
  It acts as the first active owner and needs the server mark and a reachable database.
- **The new machine.** First its own `worker.json` (the API address, machine id and name, `credentials`) and, when it has a Temporal
  certificate setting, its worker certificate in the credential store ([TLS proxy](#tls-proxy), "Certificates"); then
  `raf factory install --join`. **The code is a secret and is not an argument:** `--join` with no value asks for it with hidden input
  (nothing is echoed, not even stars) on a terminal, and reads the first line of standard input when there is no terminal
  (`raf factory install --join < code.txt`); it is asked before anything is installed, so a missing or abandoned code changes nothing.
  `--join` followed by the code still works for scripts, with a one-line warning (the progress event `secret-in-arguments`) that the code is now in
  the shell history and the process list. Rig hands the code to the release's `factory/deploy/join.ts` on its standard input, never as an
  argument of that process. The script sends the code with the machine's registration data and the certificate id to `POST /workers/join`,
  and writes the worker token it gets to the credential store. The first join binds the machine (the one-machine rule applies:
  until the queue gateway is declared a second machine is refused `queue_isolation_required` and its code stays good). Repeating the
  command on a machine that already holds a worker token changes nothing and does not call the server. An expired, used or wrong code is
  refused with one message; the answer to the owner is `raf factory machine add <name>` again.

A secret is shown only in the answer of the command that made it (the owner token, the join code) and is never in a log, a
file, an environment or a command line of a child process; the join code reaches the machine on standard input and the worker token
goes straight to the credential store. If that store cannot keep a token the join is lost with the code (the message says so): add the
machine again. The rule behind it is that **a secret must not appear in process arguments or shell history**: every `raf` option named
like a secret (token, password, code, key, secret, credential, join) takes its value hidden or from standard input
(`FACTORY_SECRET_FLAGS` in `src/commands/factory.ts`; today `--join` is the only one, the others `raf` takes are paths, names and
ids, and `--env` already refuses a setting named like a secret), and `tests/secret-arguments.test.ts` fails when a new option named
like a secret is read from the command line without that path or without a written reason that it holds none.

**A pending setup.** When the database is not up (or not migrated) when `install --server` runs, the install stays done and the answer
says `provisioning.status` `pending` and `completion` `supervisor`: the setup (the owner's name, as given or as asked, and the Telegram
id) is written to `<factory root>/setup-pending.json`, which holds no secret. The supervisor ("Supervisor" below) finishes it on its
own, without anyone at the keyboard: once `docker info` answers and the PostgreSQL container is healthy (whatever Temporal is doing),
it runs the same `provision.ts server` with `--keep-owner-token`, looking again after 2 s, then 4, 8, 16, never more than 30 s apart,
for at most 30 minutes (the numbers of the dependencies). The worker token goes to the credential store as always. The owner token
cannot be printed (no one is there to read it) and must not sit in a plain file, so the script keeps it in the **Windows credential
store**, the one `worker/credentials.ts` uses, as `owner-token-pending` under the `credentials` prefix of `worker.json`; the marker
`<factory root>/owner-token.pending` (no secret) is written before it, and the store write is part of the database transaction, so a
store that cannot keep the token rolls the owner back and the supervisor tries again. `raf factory status` is where the owner gets it:
`setup.ownerToken` shows the token **exactly once**: the status asks the script `owner-token-take`, which drops the credential and
prints it only when that call's drop succeeded (two statuses at once show it once; a store that cannot drop it shows nothing and the
token stays for the next look), and Rig then removes the marker. If the owner never runs `status` the token stays in the credential
store, protected by the user's Windows account: it is in no log, no file of Rig and no argument or environment. A refused setup (a
taken Telegram id, a bad name) is `setup.supervisor` `failed` with the reason in `setup.error` and is not repeated; running
`install --server` again writes a new request. A database that does not come within the 30 minutes is `gave-up`, and `raf factory
start` tries again. `setup.pending` is true while the file is there. `factory/tests/machine-join.test.ts` runs the whole flow on a disposable database and the real API, and
`tests/factory-join.test.ts` the Rig commands over scripted scripts; `tests/factory-setup.test.ts` the hidden code, the name question,
the supervisor finishing a pending setup (fake clock) and the owner token shown once.

### Supervisor

Autostart at logon used to be one `raf factory start`: a process that failed to start (the database container was not up yet, so
the API refused) or ended later stayed down until someone ran `start` again, and the acceptance test includes a reboot with
autostart (`architecture.md` "Local deployment", item 4; `testing.md`, the real-logon row; `temporal.md` "Windows restart": "Autostart
(if enabled) starts the worker"). One supervisor process owns that now. It is started by `raf factory start` (also when a process
failed to launch, so the logon start that finds Docker down still leaves it running; the start then reports the failure and says
the supervisor tries again) and runs `raf factory supervise`, the internal entry the usage text does not list, detached like the
processes, with the same three files (`supervisor.json` with pid and creation time, `supervisor.stop`, `supervisor.stderr`) and
`supervisor-report.json`, which it writes for `status`. A repeating Scheduled Task was not chosen because a trigger that starts
`raf factory start` every few minutes has nowhere to remember how often a process crashed, so it could not stop a crash loop.

- **What it keeps up.** The processes this machine runs (the worker; on a server also the API and the Control Worker), looking every
  5 s. It reads `current.json` and `server.json` at each look, so a machine marked a server by `install --server` gains the two
  server processes at once. A process that is not running (identity file missing, or its pid gone or reused) is started the way
  `start` starts it, under one lock (`processes.lock`) shared with `start`, so the two never start the same process twice.
- **Dependencies first.** On a server, before anything is started: `docker info` answers and the health checks of the containers
  `agent-factory-postgres-1` and `agent-factory-temporal-1` say `healthy`. Not ready: it looks again after 2 s, then 4, 8, 16,
  never more than 30 s apart, for at most 30 minutes; `status` names what is missing (`supervisor.waiting`). After 30 minutes it ends
  with `supervisor.phase` `dependencies-unavailable`. A machine that is not a server has no local dependency to wait for.
- **Restart with a limit.** A start that does not hold, or a process that ends within two minutes of its start, is a failure; a
  restart waits 5 s after the first, doubling to at most 60 s. The fifth failure in a row ends the tries for that process
  (`supervisor.gaveUp` lists it, `supervisor-report.json` keeps the reason) and nothing starts it again until `raf factory start`;
  when every process of the machine is given up on, the supervisor ends with `supervisor.phase` `gave-up`. That is the status error:
  Rig has no channel to the owner's notices (those are the server's), so the owner sees it in `raf factory status`. A process that ran
  two minutes before it ended starts the count again at one. The numbers are estimates for a home PC, not measurements.
- **Stopped on purpose is not a crash.** A process whose stop file (`<name>.stop`) is there is never started again, and the file is
  looked at again just before each start. `raf factory start` removes the file, so a start brings back what a stop took down.
- **`stop` ends the supervisor first**, then the processes in the order above, so nothing it stops is started again; the supervisor
  leaves the processes alone when it ends, and so every agent: agents are killed only with `--kill-agents`, as before.
- **A pending server setup** (above, "A pending setup") is one more thing it does at each look, never waiting: it is tried at the
  pace of the dependencies' backoff and only once PostgreSQL answers, also while the processes are still waiting for Temporal.
  `supervisor-report.json` carries `setup` (`none`, `pending`, `done`, `failed`, `gave-up`) and `setupError`, which `status` shows.
- **If the supervisor itself is gone** (killed, or the machine went down) `status` shows `supervisor.phase` `lost`; autostart at the
  next logon, or `raf factory start`, starts it again.

## Embedder container

The Decision Registry searches by meaning with a local embedding model, `BAAI/bge-m3` in its ONNX form, on the CPU. It
runs from its own compose file, `factory/deploy/embedder/compose.yml`, separate from the database stack. The container
has no route to the outside.

1. Stage the model files once, outside the repository: the `onnx` directory of `BAAI/bge-m3` at revision
   `5617a9f61b028005a4858fdac845db406aefb181`. Its pinned files are checked by SHA-256 before the HTTP listener starts,
   and the service refuses to start on any difference:

   | File | SHA-256 |
   |---|---|
   | `model.onnx` | `f84251230831afb359ab26d9fd37d5936d4d9bb5d1d5410e66442f630f24435b` |
   | `model.onnx_data` (the 2.2 GB weights) | `1eebfb28493f67bba03ce0ef64bfdc7fc5a3bd9d7493f818bb1d78cd798416b4` |
   | `tokenizer.json` | `6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790` |
   | the external constant `Constant_7_attr__value` | `cdf16f72c5d07b36484056e601ed9687f78477e5d85cee85a34f2406b7fb5906` |

   The directory must be readable by UID 65532, the user the service runs as. The image never loads PyTorch weights.
2. Build and start. `AF_EMBEDDER_MODEL_DIR` is required (compose refuses without it) and is mounted read-only at
   `/model`:

   `$env:AF_EMBEDDER_MODEL_DIR = '<model dir>'; docker compose -p af-embedder -f factory/deploy/embedder/compose.yml up -d --build`

   The image `af-embedder:local` is built from `factory/deploy/embedder/Dockerfile` (Python with `onnxruntime`,
   `tokenizers` and `numpy`, versions pinned there). The server hashes the weights before it listens, so the first
   request after a start can take several seconds to half a minute.
3. Check it. `POST /embed` with `{"texts":["text"]}` returns the model name, the revision, the SHA-256 of the weights
   and one normalized vector of 1024 numbers per text:

   `Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8088/embed' -ContentType 'application/json' -Body '{"texts":["test"]}'`

Network: the model container (`embedder`) sits only on an internal Docker network. Docker never publishes the ports of
an internal network, so a second service, `entry`, runs the same image with `forward.py` (a plain TCP relay) on that
network and on a normal one. It is the only published part and binds to `127.0.0.1` only, at port `AF_EMBEDDER_PORT`
(default 8088). Both containers run read-only with all capabilities dropped and `no-new-privileges`. To stop it:

`docker compose -p af-embedder -f factory/deploy/embedder/compose.yml stop`

Measured on this configuration (CPU, four intra-op threads; `registry-search-measurement.md`, "ONNX re-measurement"):
a query takes 38.1 ms median and 49.3 ms at the 95th percentile at batch size 1, including HTTP and the relay; the
container holds about 1.43 GB of memory (a `docker stats` snapshot); the search quality equals the PyTorch run on every
figure, so the vector threshold 0.47 holds. The measurement run is `factory/deploy/embedder/benchmark.py`, and
`python -m unittest test_server.py` in that directory runs the checksum test. The registry service does not start or
supervise this container; what the registry does while it is down is in `recovery.md`, "Decision Registry".

## Stop and start

All lines run from the repository root and need `AF_SECRETS_DIR` set (compose refuses to read the file without it);
set it once per window (and `AF_PG_PORT` too when the stack runs on another port, see Install step 3):

`$env:AF_SECRETS_DIR = $secrets`

- Stop, keep the data:

  `docker compose -p agent-factory -f factory/deploy/compose.yml stop`

- Wait until the daemon has recorded the stop (it returns at once when the container is already exited):

  `docker wait agent-factory-postgres-1`

  `compose stop` returns when the stop request is done, about a quarter of a second before the daemon marks the
  container exited; a `start` or `up -d` issued in that window is silently ignored (the daemon still sees a running
  container) and the container then ends up exited. On a scratch project this lost 11 of 12 immediate starts; with
  `docker wait` in between, 0 of 12. The same holds after `docker stop` and `docker kill`: always `docker wait` before
  a start.
- Start again:

  `docker compose -p agent-factory -f factory/deploy/compose.yml start`

  Check the result, it must print `running` (then wait for `healthy` as in Install step 3):

  `docker inspect --format '{{.State.Status}}' agent-factory-postgres-1`

  If it prints `exited`, run the start line again (after a `docker wait`).
- Remove the container, keep the data volume:

  `docker compose -p agent-factory -f factory/deploy/compose.yml down`

- Never add `-v` to `down` unless the data is to be destroyed: it deletes the volume `agent-factory_pgdata`.

The restart policy `unless-stopped` brings the container back after its main process dies (not re-run for this
document; the earlier test sent `kill -QUIT 1` inside the container and it restarted and became healthy). It does not bring back a container that was stopped by hand,
and `docker kill` counts as a manual stop. A machine reboot and a restart of Docker Desktop were not tested here (the
Docker daemon was not to be restarted); with `unless-stopped` Docker starts the container with its daemon.

A restart never turns a half-made first start into a served database: a data directory that holds a database but no
record of a completed initialisation is refused (see "A start that refuses" below), so the restart that
`unless-stopped` performs after an interrupted first start ends in a stopped container, not in a healthy one.

## Accounts

The seven accounts and their rights are in `database.md` "Accounts and rights". The application database is reachable
over the network only by the five application accounts; `af_bootstrap` (the superuser) works only on the container's
local socket, for init and recovery. The seventh account, `af_temporal`, belongs to Temporal: it reaches only the two
Temporal databases (`database.md` "The Temporal databases"), and no application account reaches those.

The `pg_hba.conf` host lines for the application accounts use the address `samenet`: a connection is accepted only
from a subnet the server itself is attached to, which is the project's own docker network (`agent-factory_default`; in
general `<project>_default`). A container on another docker network is not admitted. The server listens on the
container's interfaces (`listen_addresses = '*'`) because the published port reaches it through the container interface;
the rule above, not the listener, is the boundary, and the published port itself is bound to `127.0.0.1` on the host.

## No password in any environment

No password is in the environment or the command line of any process, at any time: not during the first-start init, not
in the running server, not in `docker inspect`, not in logs. The container gets file references only. The image's
entrypoint would read the bootstrap password into an environment variable to hand it to its temporary init server, so it
is not used as it is. The container starts through a wrapper (`factory/deploy/postgres/entrypoint.sh`, run as
`bash /etc/agent-factory/entrypoint.sh`, since a Windows bind mount has no exec bit):

- `initdb` gets the password as a file, `--pwfile=/run/secrets/af_bootstrap`, set in `POSTGRES_INITDB_ARGS`.
- The image's own `psql` calls on its temporary init server authenticate through a libpq service file. The wrapper
  writes it into one private directory in tmpfs, `/dev/shm/af-init.*` (mode 0600, owned by the postgres user), and
  exports only its path as `PGSERVICEFILE` with `PGSERVICE` (a path is not a secret) and the directory as
  `AF_INIT_DIR`. The file holds the real password, which the shell copies from the secret file with `cat`: no variable
  and no argument of any process holds it. The passfile that `init/10-roles.sh` makes for its own `psql` is made in the
  same directory and nowhere else. During the first start the wrapper stays the parent of the image's entrypoint (and
  forwards signals to it), so its exit trap removes the directory, and with it every file in it, on every way out:
  success, a failing init script, a signal, a crash. Only a SIGKILL of the wrapper skips the trap; the files are in
  tmpfs, which the stop of the container discards.
- No `POSTGRES_HOST_AUTH_METHOD` and no `POSTGRES_PASSWORD` is ever set in the container's configuration, so the image
  appends only its `scram-sha-256` rule to the data directory's `pg_hba.conf` and no trust rule is ever written, at any
  instant, a kill included. The image's check that a password is given is met by a constant inside the wrapper process
  that is not the secret and opens no role. The server reads the mounted `/etc/agent-factory/pg_hba.conf`
  (`-c hba_file=...`), not the one of the data directory.
- `init/99-finish.sh` is the last init script: it removes the service file early, only guards against a trust rule (it
  fails the init when one is found and rewrites nothing), and only then creates the marker `.af-init-complete` (see
  "A start that refuses").

The healthcheck proves a usable database, in three steps that must all hold: a TCP `pg_isready -h 127.0.0.1` (the init
server of the image has no TCP listener, so a TCP answer means the final server is up), the marker `.af-init-complete`
in the data directory, and a real login as `af_backup` with `select 1`. The login reads the password from one fixed
passfile, `/dev/shm/af-healthcheck.pgpass` (tmpfs, mode 0600), which the wrapper rewrites from the secret file at every
start of the container. The check makes no file of its own, because docker kills a check that runs past its timeout and
a per-check file would be left behind. No password is in a command line or an environment.
Checked by tests:
`factory/tests/first-start.test.ts` samples the environment and the command line of every process in the container
continuously through the whole first start, as root and as the postgres user, and looks for the passwords and for a
leftover passfile; `factory/tests/hardening.test.ts` scans inspect output, logs and the command lines and environments
of all processes during a running dump.

## A start that refuses

The image skips its whole initialisation when the data directory already holds a database (`PG_VERSION`). A first start
that was cut off (a stop, a crash, a failing init script) leaves such a directory with part of the roles missing, and a
plain restart would then serve it as if it were complete. So the last step of a successful initialisation
(`init/99-finish.sh`) creates the marker file `.af-init-complete` in the data directory, and the wrapper
(`factory/deploy/postgres/entrypoint.sh`) starts the server only when the marker is there, or when the directory is empty
(a first start).

A data directory with `PG_VERSION` and without the marker is refused: the container stops with a non-zero exit code and
prints `refusing to start` and a pointer to this section on its error output, and it never reports `healthy`. The
refusal changes nothing in the data directory. Read the reason:

`docker logs agent-factory-postgres-1`

Under `unless-stopped` Docker tries again, and each attempt ends the same way, which is the intended result: a refused
volume is never served. Stop it with `docker compose -p agent-factory -f factory/deploy/compose.yml stop`.

An interrupted first start, on a volume that holds nothing worth keeping (the first start of a new install or of a
scratch project): take the container down (the volume stays), delete the volume, and start again from Install step 3.
The deletion line proves first, on the same line, that the volume is the one this stack made, and stops with `refusing`
when a volume of that name is someone else's. Never do this on a volume with real data: the deletion cannot be undone.

`docker compose -p agent-factory -f factory/deploy/compose.yml down`

`& $proveVolume 'agent-factory'; docker volume rm agent-factory_pgdata`

A database made before the marker existed (a legacy database) is refused too, although it is complete. The wrapper does
not mark it by itself, because it cannot tell a complete database from a half-made one without logging in to a server
that is not running. The owner marks it once, after checking it, while the previous version still runs and answers (the
check needs a running server; the new wrapper refuses to start an unmarked one). The whole ordered sequence, with the
backup before it, the proof that the same data is served afterwards and the way back, is "Upgrade of a running stack"
below; a stack that already restarts in a loop has its own way out there. The two commands that do the marking are
described here. The check is a script, read-only, run from the repository root:

`node factory/deploy/verify-init.ts --without-temporal`

(Without the flag the command also judges the Temporal part, see below; a database made before Temporal existed has
none, hence the flag in this marking.) For another project name, run the same command with `--project` and the name added at the end; for a container made by
hand that belongs to no project (the restart-loop way out below), name the container instead, as in the checks of that procedure (the two options
cannot be combined: exit 2). It verifies, as `af_backup` in one session, every postcondition of
`init/10-roles.sh`, `init/20-temporal.sh` and `init/99-finish.sh`: the seven roles (`af_bootstrap`, the five application
roles and `af_temporal`) and their attributes (only `af_bootstrap` is a superuser;
no other role may create roles or databases, replicate or bypass row security), that no role is a member of another,
the read-only and timeout settings of `af_reader`, the owner of the database and of its schemas, the connect and schema
rights of `PUBLIC` and of the application roles, the effective privileges of every role on every table, view, sequence
and function of the database (compared with the intended set, so an extra grant fails as surely as a missing one; the
intended set comes from the same definition as the init scripts' checks), no column-level grants, the `vector`
extension, the default privileges, no leftover service file and no trust rule in the data directory's `pg_hba.conf`.
Authentication is proved on the running server, not on
a file: the rules the server really uses are read as `af_bootstrap` from `pg_hba_file_rules` (whatever file the server's
`hba_file` names; the failure message names it) and every rule must be
`scram-sha-256` or `reject`, because an active `trust` rule would let any password in and a successful login would then
prove nothing. The file must not be newer than the server's last load of its configuration (otherwise the rules shown
are not the ones the server runs, and the check fails: reload or restart the server), and a login as `af_bootstrap`
over TCP must be refused by the rules in every database of the cluster (`postgres`, `agent_factory`, `template1`). Each application role then logs in over TCP with the password of its secret file, and one more login as
`af_api` with a password that is in no secret file must be refused. Each check prints `ok` or `FAIL <name>: <reason>`, and the script exits 0 only when all of
them pass (1 when any fails, 2 on a wrong argument). The list of checks is `factory/deploy/init-postconditions.ts`; a
test (`factory/tests/verify-init.test.ts`) fails when a statement of the init scripts has no check, so the two cannot
drift apart. Passwords are not in the catalogs, so they are proved by the real logins, not read.

The same command also proves the two Temporal databases (their owner, that the Temporal role logs in to each with the
password of its secret file, that it is refused by the rules and holds no right in `agent_factory`, `postgres` and
`template1`, and that no application role holds any right in a Temporal database). A database made before Temporal
existed has neither the role nor the databases, so for it (the marking below and the steps of the upgrade that run
against it) the command takes the flag --without-temporal: the role `af_temporal`, its databases and its rule in
`pg_hba.conf` are then neither required nor forbidden (the rule is accepted only in its intended form, absent or present;
any other rule that names the Temporal role is still reported), and everything else is checked as above. The flag is never used on a
new installation, and `deploy/bootstrap-temporal.ts` ("Adding Temporal to an existing installation") is what makes a
legacy database complete, after which the command without the flag must pass.

If any check fails, do not create the marker: the database is half-made or was changed, and the recovery is a restore
from a known-good backup (`recovery.md`), not a marking.

When all checks pass, create the marker. The variable holds the container name, so the command is the same for another
project name:

`$container = 'agent-factory-postgres-1'`

`docker exec -u postgres $container touch /var/lib/postgresql/data/.af-init-complete`

Then confirm it, which adds the check that the marker exists:

`node factory/deploy/verify-init.ts --with-marker --without-temporal`

Start (or wait for the next automatic attempt) and wait for `healthy` as in Install step 3. Do not use `compose start`
or `docker start` on the old container to bring it back after an update: they restart the container as it was made, with
the old entrypoint. The container of the new revision is made by `up -d` (see the next section).

## Upgrade of a running stack

Applies to a stack that runs from an earlier revision of `factory/deploy` (made before the marker `.af-init-complete`
and the start wrapper existed) and is to run the revision of the repository now. Updating the repository and running
`up -d` at once is wrong: compose recreates the container from the new file, the new wrapper refuses the unmarked data
directory, and `unless-stopped` restarts the refused container again and again, while the marking commands need a
running container. The order below avoids that. Every step is a command to run and read; stop at the first one that does
not do what its text says. Set `AF_SECRETS_DIR` (and `AF_PG_PORT` when the stack runs on another port) in this window
first, as in "Stop and start":

`$env:AF_SECRETS_DIR = $secrets`

Upgrade, in this order:

1. Save the deploy files of the revision that runs now, before the repository is updated: the way back needs them. The
   copy refuses to overwrite a directory that exists. When the repository was already updated, check out the old
   revision into a separate working tree and copy from there instead:

   `if (Test-Path $old) { throw "refusing: $old exists" } else { Copy-Item -Recurse factory/deploy $old }`

2. Update the repository:

   `git pull --ff-only`

   The new revision mounts a seventh secret, `af_temporal`, which the old directory does not have, and compose refuses to
   create the container (step 8) while a secret file is missing. Add it now; the command creates only the files that
   are missing and leaves the six that exist as they are:

   `node factory/deploy/setup-secrets.ts $secrets`

3. Take a backup and check it restores (see "Backup" and "Restore check"). The backup command prints `backup written: <manifest path>`;
   the check takes exactly that manifest, never "the newest one" of the directory, which may belong to another backup:

   `node factory/deploy/backup/backup.ts --target $backups`

   `$manifest = Join-Path $backups 'af-<UTC stamp>-<8 hex>.manifest.json'` (the `<UTC stamp>-<8 hex>` part of the name the command above printed)

   `node factory/deploy/backup/restore-check.ts --manifest $manifest`

4. Record what runs now: the container id, the data volume's name and the system identifier of the database (a number
   that belongs to the data and survives every recreation of the container). The record is a new file next to the
   backups; the proof comes first on the same line:

   `$record = Join-Path $backups ('upgrade-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')`

   `& $proveVolume 'agent-factory'; $id = docker inspect --format '{{.Id}}' agent-factory-postgres-1; $m = docker inspect --format '{{json .Mounts}}' agent-factory-postgres-1 | ConvertFrom-Json; $vol = ($m | Where-Object { $_.Destination -eq '/var/lib/postgresql/data' }).Name; $sysid = ((docker exec -u postgres agent-factory-postgres-1 /usr/lib/postgresql/16/bin/pg_controldata /var/lib/postgresql/data | Select-String 'Database system identifier').Line -replace '\D', ''); if (-not $id -or -not $vol -or -not $sysid) { throw "refusing: the record would miss a container id, a volume or a system identifier" }; @{ container = $id; volume = $vol; system = $sysid } | ConvertTo-Json | Out-File -NoClobber -Encoding ascii $record`

   `Get-Content $record`

   The record must show a container id, the volume `agent-factory_pgdata` and a system identifier of about 19 digits.

5. Check the database that runs, with the old container still up (read-only; every line must be `ok`, see "A start that
   refuses" for what it covers). The database was made before Temporal existed and has no Temporal role or databases
   yet, so the Temporal part is left out (the flag --without-temporal, here and in every check of this section until
   "Adding Temporal to an existing installation" has been run):

   `node factory/deploy/verify-init.ts --without-temporal`

   When it exits 1, do not go on: restore from a known-good backup (`recovery.md`).

6. Mark it, then confirm the marker:

   `docker exec -u postgres agent-factory-postgres-1 touch /var/lib/postgresql/data/.af-init-complete`

   `node factory/deploy/verify-init.ts --with-marker --without-temporal`

7. Stop the old container and wait until the daemon has recorded the stop:

   `docker compose -p agent-factory -f factory/deploy/compose.yml stop`

   `docker wait agent-factory-postgres-1`

8. Create the container of the new revision on the same volume, with the same secrets directory and port:

   `& $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d postgres`

   (`up -d postgres` names the service on purpose: the file now also holds the Temporal services, which cannot start
   on a volume that has no Temporal role yet. They are started by "Adding Temporal to an existing installation".)

9. Wait for `healthy` (at most 3 minutes), then confirm that this is the new container on the old data before any
   client connects. Each line below stops with `refusing` when its fact is wrong; when one does, do not start any client
   and go to "Roll back":

   `$i = 0; while ($i -lt 60 -and (docker inspect --format '{{.State.Health.Status}}' agent-factory-postgres-1) -ne 'healthy') { Start-Sleep 3; $i++ }`

   `$r = Get-Content (Get-ChildItem $backups -Filter 'upgrade-*.json' | Sort-Object LastWriteTime | Select-Object -Last 1).FullName -Raw | ConvertFrom-Json`

   `if ((docker inspect --format '{{.State.Health.Status}}' agent-factory-postgres-1) -ne 'healthy') { throw "refusing: the new container is not healthy" }`

   `$id = docker inspect --format '{{.Id}}' agent-factory-postgres-1; if (-not $r.container -or -not $id -or $id -eq $r.container) { throw "refusing: this is still the old container, or an id is missing" }`

   `if ((docker inspect --format '{{json .Config.Entrypoint}}' agent-factory-postgres-1) -notmatch 'entrypoint\.sh') { throw "refusing: the container does not start through the wrapper" }`

   `if ((docker inspect --format '{{json .Config.Healthcheck.Test}}' agent-factory-postgres-1) -notmatch 'af-init-complete') { throw "refusing: the container has the old healthcheck" }`

   `$m = docker inspect --format '{{json .Mounts}}' agent-factory-postgres-1 | ConvertFrom-Json; $vol = ($m | Where-Object { $_.Destination -eq '/var/lib/postgresql/data' }).Name; if (-not $r.volume -or -not $vol -or $vol -ne $r.volume) { throw "refusing: the container serves another volume, or a volume name is missing" }`

   `$sysid = ((docker exec -u postgres agent-factory-postgres-1 /usr/lib/postgresql/16/bin/pg_controldata /var/lib/postgresql/data | Select-String 'Database system identifier').Line -replace '\D', ''); if (-not $r.system -or -not $sysid -or $sysid -ne $r.system) { throw "refusing: the database is not the one recorded, or an identifier is missing" }`

   `node factory/deploy/verify-init.ts --with-marker --without-temporal`

The upgrade ends here, and the stack runs without Temporal: the new container has the rule of the Temporal role in its
`pg_hba.conf` and mounts its secret, but the role and the databases are not made yet (an existing data directory does
not run the init scripts again). When Temporal is wanted, run "Adding Temporal to an existing installation" below once
the upgrade has passed; from then on the checks are run without the flag --without-temporal.

Roll back, when step 9 failed or the new revision is not wanted. The old revision is started again from the copy of
step 1, on the same volume (the data was not changed by the upgrade except for the marker file, which the old revision
ignores). The old container is not brought back with `start`: that is a container of a file that may no longer match
the repository; it is made again from the copy:

1. Stop the new container and wait for the stop:

   `docker compose -p agent-factory -f factory/deploy/compose.yml stop`

   `docker wait agent-factory-postgres-1`

2. Make the container from the old files (the proof first, on the same line), and wait for `healthy`:

   `& $proveVolume 'agent-factory'; docker compose -p agent-factory -f "$old/compose.yml" up -d`

   `$i = 0; while ($i -lt 60 -and (docker inspect --format '{{.State.Health.Status}}' agent-factory-postgres-1) -ne 'healthy') { Start-Sleep 3; $i++ }`

3. Confirm the same data is served (the line stops with `refusing` when not) and that the server answers:

   `$r = Get-Content (Get-ChildItem $backups -Filter 'upgrade-*.json' | Sort-Object LastWriteTime | Select-Object -Last 1).FullName -Raw | ConvertFrom-Json`

   `$sysid = ((docker exec -u postgres agent-factory-postgres-1 /usr/lib/postgresql/16/bin/pg_controldata /var/lib/postgresql/data | Select-String 'Database system identifier').Line -replace '\D', ''); if (-not $r.system -or -not $sysid -or $sysid -ne $r.system) { throw "refusing: the database is not the one recorded, or an identifier is missing" }`

   `node factory/deploy/verify-init.ts --with-marker --without-temporal`

   (The old revision does not know the Temporal role. Whether or not Temporal was added in between, the database keeps it
   and the old revision ignores it; the flag --without-temporal makes the check neither require nor forbid it.)

A stack that already restarts in a loop (the repository was updated and `up -d` was run before the database was
marked): the container never becomes healthy and `docker logs agent-factory-postgres-1` says `refusing to start`. The
data is intact. The way out starts one container on the volume that does not run the wrapper (the image's own
entrypoint, with the service's own settings), checks and marks the database there, and then makes the container of the
service again:

1. Stop the looping container and wait for the stop:

   `docker compose -p agent-factory -f factory/deploy/compose.yml stop`

   `docker wait agent-factory-postgres-1`

2. Start the one-off container on the volume (the proof first, on the same line). The checks below name it
   by its container name (the option `container` of `verify-init.ts`), so they need no project or service label to find it:

   `& $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml run -d --no-deps --name agent-factory-oneoff --entrypoint docker-entrypoint.sh postgres postgres -c hba_file=/etc/agent-factory/pg_hba.conf`

   (The first `postgres` is the service, the rest is the server command of the service, which an overridden entrypoint
   does not keep: without it the container exits at once with nothing to run.)

3. Wait for `healthy` is not available here (the one-off has no wrapper-made passfile); wait until it answers, then check
   and mark as in steps 5 and 6 above, naming the one-off container:

   `$i = 0; while ($i -lt 60 -and (docker exec agent-factory-oneoff pg_isready -h 127.0.0.1 -U af_backup) -notmatch 'accepting') { Start-Sleep 3; $i++ }`

   `node factory/deploy/verify-init.ts --container agent-factory-oneoff --without-temporal`

   `docker exec -u postgres agent-factory-oneoff touch /var/lib/postgresql/data/.af-init-complete`

   `node factory/deploy/verify-init.ts --container agent-factory-oneoff --with-marker --without-temporal`

4. Stop the one-off container, wait for the stop, remove it (only after checking that it is the one-off container of
   this project) and make the container of the service on the marked volume:

   `docker stop agent-factory-oneoff`

   `docker wait agent-factory-oneoff`

   `if ((docker inspect --format '{{json .Config.Labels}}' agent-factory-oneoff | ConvertFrom-Json).'com.docker.compose.oneoff' -ne 'True') { throw "refusing: not a one-off container" } else { docker rm agent-factory-oneoff }`

   `& $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d postgres`

   Then confirm as in step 9 (the record of step 4 exists only when step 4 was run before the update; without it, check
   the health, the entrypoint and `verify-init.ts --with-marker --without-temporal`). The new container needs the
   `af_temporal` secret, so run `node factory/deploy/setup-secrets.ts $secrets` before this `up -d` when the secrets
   directory is older than this revision.

## Adding Temporal to an existing installation

A new installation gets the Temporal role and its two databases from `20-temporal.sh` at the first start, and needs
nothing from this section. An installation whose data directory exists already does not run the init scripts again, so
the role and the databases are added by one command that runs as `af_bootstrap` over the local socket and applies the
same idempotent SQL (`factory/deploy/postgres/init/lib/temporal.sql`) the init script applies. It never touches
`agent_factory`. In this order, from the repository root:

1. Add the missing secret. The command creates only the file that is missing (`af_temporal`) and leaves every other
   file as it is:

   `node factory/deploy/setup-secrets.ts $secrets`

2. Recreate the stack, so the container mounts the seventh secret and the new `pg_hba.conf` (with the rule of the
   Temporal role). A stack made before the marker existed was recreated by "Upgrade of a running stack" above (do that
   first); a stack that already has the marker is recreated by the command of its step 8:

   `$env:AF_SECRETS_DIR = $secrets; & $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d postgres`

   Wait until the container is `healthy`.

3. Apply the role and the databases:

   `node factory/deploy/bootstrap-temporal.ts`

   For another project or container the same command takes `--project` and a project name, or `--container` and a
   container name, added at the end (not both). On success it prints that `af_temporal` and the two databases
   `af_temporal` and `af_temporal_visibility` are in place and that the role logs in over TCP to its database. It exits 1
   with the reason when the secret `af_temporal` is not mounted in the container (step 1 or 2 was skipped), when the
   container does not exist or when the login does not work, and 2 on a wrong argument.

4. Check the whole set, which now includes the Temporal role, the ownership and the rights of both databases, and the
   two sides of the separation (the Temporal role is refused by the rules and holds no right in `agent_factory`,
   `postgres` and `template1`, and no application role holds any right in a Temporal database):

   `node factory/deploy/verify-init.ts`

The command can be repeated at any time: when everything is in place it changes nothing, and when something was changed
by hand (an attribute of the role, a missing database, a wrong owner, a grant to PUBLIC) it puts it back. It also sets
the role's password again from the secret file, so it is the way a changed `af_temporal` secret reaches the server.

## Temporal server

The Temporal server is three compose services next to Postgres. They hold no data: all of it is in the databases
`af_temporal` (persistence) and `af_temporal_visibility` (visibility, SQL, no Elasticsearch) that "Adding Temporal to an
existing installation" or the first start made. Their images are pinned by digest in `factory/deploy/compose.yml`, the
way the Postgres image is:

| Service | Image | Role |
|---|---|---|
| `temporal-setup` | `temporalio/admin-tools:1.32.2` (digest `sha256:4a95866e...`) | one-shot: creates and updates the schema of both databases, then exits |
| `temporal` | `temporalio/server:1.32.2` (digest `sha256:7bf69188...`) | the server, frontend gRPC on `127.0.0.1:7233` |
| `temporal-ui` | `temporalio/ui:2.58.1` (digest `sha256:ac3c13ed...`) | the web UI, only with the profile `ui`, `127.0.0.1:8233` |

The ports of Postgres and Temporal are published on `127.0.0.1` only; the only service that can be published on another
address is the TLS proxy ("TLS proxy", `AF_PROXY_BIND`). `AF_TEMPORAL_PORT` and `AF_TEMPORAL_UI_PORT` change the two host ports (the
same way `AF_PG_PORT` does for Postgres). The Python and TypeScript SDK of the application connects to
`127.0.0.1:7233`, and so does the Control Worker, in plaintext and without the proxy (`security.md` D6): the loopback
port is the owner's, not a worker's. `factory/tests/deploy-ports.test.ts` fails when a port is published on any address
but `127.0.0.1`. The stack creates no namespace: the application registers its own.

**Start.** The `af_temporal` secret and the role and databases must exist (Install, or "Adding Temporal to an existing
installation"). Then, from the repository root, with `AF_SECRETS_DIR` set as above:

`$env:AF_SECRETS_DIR = $secrets; & $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d temporal`

This starts Postgres if it is not running, waits until it is `healthy`, runs the schema step to its end, and only then
starts the server, which becomes `healthy` when its HTTP API answers a request that needs the cluster record in the
database. Starting the stack without a service name starts everything but the UI, the TLS proxy included, which needs its
certificate files ("TLS proxy"); name the services (`postgres`, `temporal`) to start without it. The UI is started with
the profile:

`$env:AF_SECRETS_DIR = $secrets; & $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml --profile ui up -d temporal-ui`

**The schema step** runs at every `up`, not only at the first. `temporal-sql-tool` creates the versioning tables when
they are missing and then applies every versioned file above the version stored in the database, for the persistence
database and then the visibility database. It is forward only (never `--overwrite`, which drops the tables) and does
nothing when the database is at the version of the image, so it is safe to run again after a restart or a restore. If it
fails the server does not start, and `docker compose ... logs temporal-setup` says why.

**Passwords.** The server's configuration (`factory/deploy/temporal/config.yaml.tmpl`) holds a marker instead of the
password; the wrapper writes the real configuration into tmpfs from the secret file, then runs the server as the image's
unprivileged user. The schema tool takes its password only from a flag or the variable `SQL_PASSWORD` (it does not read a
passfile); the script sets the variable on the one command that needs it, so no password is in `docker inspect`, in the
container's environment or in any command line. `factory/tests/temporal-compose.test.ts` scans all three.

**`numHistoryShards` is 512 and is never changed.** The number is written into the persistence database at the first
start and cannot be changed afterwards, and the server refuses to start when the stored value differs from the
configuration. 512 is the value the Temporal project recommends for a small production cluster ("Scaling Temporal: the
basics", temporal.io/blog; the development default is 4); the comment in `config.yaml.tmpl` names the source. A different
number means a new cluster in a new database.

**Restart and reboot.** `docker compose restart temporal` and a stop of the whole stack followed by a start of every
container started at once with no order (what a reboot does: Docker starts the containers with `unless-stopped` together,
without the `depends_on` order) both leave the workflow history in place. A server that is started before Postgres can
answer exits, and the restart policy starts it again until it does not. `factory/tests/temporal-compose.test.ts` runs a
workflow, does each of the two, and reads the history back. A reboot of the machine itself and a restart of Docker
Desktop were not tested here (the Docker daemon was not to be restarted).

**Upgrade.** The rule (`audit.md`) is one minor version at a time, each at its latest patch: from 1.32 to 1.33, never
1.32 to 1.34. For each step, in this order: take a backup ("Backup"), set the new image tags and digests of
`temporal-setup`, `temporal` and `temporal-ui` in `compose.yml`, then run `up -d temporal`. The order of the work is the
order of the compose dependencies: the persistence schema, then the visibility schema (both by `temporal-setup` with the
new admin-tools image), then the server binary. The schema tools are forward only, so a rollback is the binary only: put
the previous server tag back and run `up -d temporal` again; the schema stays at the newer version. If the previous
binary does not start on it, the way back is a restore from the backup taken before the step. `numHistoryShards` is not
touched by an upgrade.

**Recovery order.** PostgreSQL restored and healthy, then the schema step, then the server, then workers and the API;
`recovery.md` ("Temporal server") has the steps, and "Temporal in backup and recovery" below says what the backup holds.

## TLS proxy

The proxy is the one entrance of the stack from outside the machine (`security.md` T25). It is an Envoy container, the
service `proxy` in `compose.yml`, pinned by version and digest like the others (`envoyproxy/envoy:v1.34.1`, digest
`sha256:007da57c...`). Temporal and the API stay on `127.0.0.1`; nothing else listens on an external address.

| Listener (in the container) | Host port setting | Default | What it does |
|---|---|---|---|
| `7234` | `AF_PROXY_TEMPORAL_PORT` | `7234` | Temporal gRPC with mutual TLS: a client without a certificate of the proxy's CA is refused in the handshake. Calls are checked against a method allowlist per certificate identity ("Allowlist" below), then passed to `temporal:7233`. |
| `8443` | `AF_PROXY_API_PORT` | `8443` | the API over TLS with the proxy's server certificate. No client certificate: the API authenticates by device token (`security.md` D5). Passed to the API on the host loopback. |

`AF_PROXY_BIND` is the address both ports are published on. Its default is `127.0.0.1`, so nothing leaves the machine
until the operator names an address (for example the LAN address of the machine); the Windows firewall rule that lets
that address in is the operator's. `AF_API_PORT` (default 8787, the port of the API process) tells the proxy where the
API is: the container reaches it through the name `host.docker.internal`, which Docker Desktop for Windows maps to the
host and which `compose.yml` also maps to the host gateway. On a native Linux Docker the host gateway is not the
loopback, so a loopback-bound API is not reachable from the container there; that setup is not covered.

**Certificates.** One CA signs everything; the files are made by one command, and no certificate is made by hand. The
files are written into `proxy` under the secrets directory, the key files restricted the way the secrets directory is
(a key file that cannot be restricted is not written), and nothing is overwritten: to issue again, remove the old file
first. The algorithm is ECDSA P-256 with SHA-256; the lifetimes are 5 years for the CA, 1 year for the server
certificate and 90 days for a worker certificate. A worker certificate works only while its id is in the allowlist
(`workers.allow`, kept by the command from a registry of the ids it issued), so a certificate is retired by revoking its
id, not by waiting ("Revoking").

1. The CA, once. `ca.key` stays in this directory only; it is not given to the proxy container or to any worker:

   `npm --prefix factory run proxy-certs -- ca --dir "$secrets/proxy"`

2. The server certificate, for the names and IPv4 addresses a client connects to (the first is the common name). A
   client that connects to a name that is not in the list refuses the certificate:

   `npm --prefix factory run proxy-certs -- server --dir "$secrets/proxy" --names "192.168.1.20,af.example.lan"`

3. One worker certificate per worker machine. Its identity is the URI `spiffe://agent-factory/worker/<id>` in the
   certificate; the proxy accepts exactly the ids of the allowlist, one principal per id, and no other identity even
   when the CA signed it. `--out` is required: it is the directory to copy to the worker machine and receives
   `worker-<id>.crt`, `worker-<id>.key` and `ca.crt` (the public half). It cannot be the CA directory or inside it, so
   a worker's key is never written beside `ca.key`; the command also adds the id to the registry and the allowlist:

   `npm --prefix factory run proxy-certs -- worker --dir "$secrets/proxy" --id worker-1 --out "$secrets/worker-1"`

   Without a queue gateway there is one live worker id: issuing a second is refused (the message names `revoke`) and
   writes nothing, because a second machine's certificate would be on the allowlist although its registration is
   refused (D28). `--replaces worker-1` (the id being replaced) renews under a new id and revokes that old one in the same write.

   A CA made before the allowlist existed has none, and the proxy refuses to start until it is written from the CA's
   registry (it names the ids issued since then, so a worker made earlier is issued again):

   `npm --prefix factory run proxy-certs -- allowlist --dir "$secrets/proxy"`

A worker connects to `<name>:7234` with TLS, `ca.crt` as the root, and its certificate and key as the client pair.

**Start.** The four files the proxy reads (`ca.crt`, `server.crt`, `server.key` and the allowlist `workers.allow`) are compose secrets of the `proxy`
service only: `up -d postgres` and `up -d temporal` work before they exist, and `up -d proxy` without them refuses to
start the proxy. They are copied into tmpfs at the start and the wrapper `factory/deploy/proxy/entrypoint.sh` renders
the configuration (`factory/deploy/proxy/envoy.yaml.tmpl`) there, so no key is in the image, in `docker inspect` or in
a command line. From the repository root:

`$env:AF_SECRETS_DIR = $secrets; & $proveVolume 'agent-factory'; docker compose -p agent-factory -f factory/deploy/compose.yml up -d proxy`

The proxy starts after the Temporal server is `healthy` and becomes `healthy` itself when its listeners are up (the
admin port, `127.0.0.1` inside the container, is not published). Starting the stack without naming a service starts
the proxy too, so that start needs the four files.

**Allowlist (`security.md` S6).** The rule is default deny: a call that matches no entry is answered
`PERMISSION_DENIED` (HTTP 403, gRPC status 7). The identities with an entry are the worker certificates of the
allowlist, one exact principal per id; a certificate the CA signed whose id is not listed passes the handshake and is
refused every call. A worker may
call `PollActivityTaskQueue`, the `RespondActivityTask` calls (`Completed`, `Failed`, `Canceled`, each also by id),
`RecordActivityTaskHeartbeat` (also by id), and the three calls the TypeScript worker makes around its polling
(`GetSystemInfo`, `DescribeNamespace`, `ShutdownWorker`). It is refused everything else, in particular
`StartWorkflowExecution`, `UpdateWorkflowExecution`, `PollWorkflowTaskQueue` and `RespondWorkflowTaskCompleted`, so a
worker can neither start nor decide a workflow. The owner does not use the proxy: the owner's tools reach Temporal on
the loopback port 7233. The proxy decides by identity and method, not by task queue name (the queue is in the message
body, which its rule does not read), so it cannot refuse a worker a queue; what keeps the queue `control` away from
workers is that no activity task is ever put on it: the server steps are local activities of the workflow worker
(`security.md` D28, T26). With one machine every identity is that machine's, so binding a certificate to its queues is
not needed now; with a second machine any worker certificate could take another's activities, which is why a second
machine is refused until a gateway does the binding, and the certificate command refuses a second live worker id for the same reason. Each call is logged to the container's output with the
certificate identity, the method, the HTTP status and the gRPC status (`docker compose -p agent-factory -f factory/deploy/compose.yml logs proxy`).

**Rotation.** The proxy reads its files once, at the start; a changed file takes effect with
the "Start" line run again with `--force-recreate` added before `proxy` (and the same proof).
A worker certificate is renewed before its 90 days end: issue a new one under a new id and copy it to the worker
machine with `npm --prefix factory run proxy-certs -- worker --dir "$secrets/proxy" --id worker-2 --out "$secrets/worker-2" --replaces worker-1`
(`worker-1` is the old id, `worker-2` the new one): the old id leaves the allowlist in
the same write and stops being accepted at the proxy restart. An id is never issued twice: a revoked id stays in the registry. The server certificate
is renewed before its year ends (remove the old `server.*` files and issue it again); clients that pin `ca.crt` need no
change while the CA stays.

**Revoking.** There is no revocation list. `npm --prefix factory run proxy-certs -- revoke --dir "$secrets/proxy" --id worker-1`
removes the id from the allowlist; it takes effect at the next proxy start (the "Start" line with `--force-recreate`),
which also drops the open connections, and until then the running proxy still accepts the id. A certificate of an id
that is still listed stays valid until it expires (90 days), so give each worker its own id. When the CA's key leaks
(`ca.key` leaving `$secrets/proxy`), nothing short of replacing the CA helps: remove the `ca.*`, `workers.*` and
`server.*` files, make the CA, the server certificate and every worker certificate again, and start the proxy again.
The same text is in `security.md` ("Revoking a worker certificate") and `recovery.md`.

## Temporal in backup and recovery

Only the Postgres side of Temporal is backed up: the Temporal server keeps no state of its own outside the two
databases, so its container and its schema step are made again from `compose.yml` ("Temporal server" above). When the server holds both Temporal databases the backup carries them too, in this order: the
application dump first, then each of `af_temporal` and `af_temporal_visibility`, dumped as the role `af_temporal` with
`pg_dump -Fc`, each in its own snapshot. The files are `af-<UTC stamp>-<8 hex>.<database>.dump` and a `.sha256` file
for each, next to the application dump, and the manifest gets a `temporal` section with the databases and their row
counts. A server that holds both databases is backed up with both, and one that holds neither (a stack that was never
given Temporal) is backed up as before, with no `temporal` section. A server that holds only one of them is refused
before a backup is written, with the advice to repair it with `node factory/deploy/bootstrap-temporal.ts`.

The restore check restores the Temporal dumps into the empty databases its scratch server made at its own init, as the
role `af_temporal` (the owner the objects have in the live system, not the superuser), compares the row counts with the
manifest, exactly as it does for the application database, and reads the owner of every restored table, sequence and
schema: any object not owned by `af_temporal` fails the check. `restore.ts` does the same in the new project. A backup
with a `temporal` section whose file is missing or whose checksum does not match is refused by content, like the
application dump. A manifest without a `temporal` section that has `<name>.af_temporal.dump` or
`<name>.af_temporal_visibility.dump` files next to it is refused too, so a Temporal history cannot be left out of a
restore unnoticed.

The three dumps are not one snapshot: the application database and the two Temporal databases are read at slightly
different moments, so after a restore the workflow state that Temporal holds and the application tables it refers to
can differ by what happened in between. Reconcile them after the restore as `database.md` ("The Temporal databases")
describes, before the Temporal server is started on the restored project. These tools restore the databases and do not
start the Temporal server; its place in the recovery order is in "Temporal server" above and in `recovery.md`.

## Backup

Reads through `af_backup` (select only), inside the container. From the repository root:

`node factory/deploy/backup/backup.ts --target $backups`

The server dumped is the project `agent-factory`. After a switch-over to a restored project, name it (see
`recovery.md`):

`node factory/deploy/backup/backup.ts --target $backups --project $project`

The command needs no `AF_SECRETS_DIR`: the password is read inside the container.

A backup holds the whole database, so the backups directory must be protected like the secrets directory: open to the
current user, SYSTEM and Administrators only. A target that is missing is created and restricted that way by the
command. A target that already exists is only verified (by SID, so a localized system does not matter): when it is
open to anyone else the backup refuses before it writes a byte, names the entries and changes nothing. Restrict an
existing directory once with (the last entry is the current user):

`icacls $backups /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$((whoami /user /fo csv /nh | ConvertFrom-Csv -Header n,s).s):(OI)(CI)F"`

An entry the directory holds for another account itself (not inherited) stays after this command; remove it with
`icacls $backups /remove` and the account's name. Verify the result with the check of the header, which runs the check
of the secrets directory on this directory and keeps only its access findings (a directory of backups holds no secret
files, so the "file is missing" findings do not apply); it stops with `refusing` and the entries when the directory is
missing, is not a directory, is open to anyone else or can be committed, and prints nothing when the directory is fine:

`& $protectedDir $backups`

The run's private staging directory inside the target gets the same access explicitly and the result is read back
before the first dump byte is written, so no dump is ever written under an access it merely inherited.

It writes `af-<UTC stamp>-<8 hex>.dump`, `.dump.sha256` and `.manifest.json`; the UTC stamp has the form `yyyyMMddTHHmmssZ`. The name is the UTC time plus 8 random hex digits, so two runs never
share a name, also when started at once into one directory; every file is created exclusively (an existing file is
never overwritten or removed), and the manifest is linked into place last, so only a backup with a manifest is
complete. When the server holds the two Temporal databases, each also gets its own `.<database>.dump` and `.sha256`
file (see "Temporal in backup and recovery"). A failed write or a dying `pg_dump` removes this run's own partial files
and exits non-zero. Row counts and
foreign keys in the manifest come from the same snapshot as the dump, so a backup taken while the application writes
is still consistent. The backups directory also holds `af-erasures.json`, the file the API writes at every emergency erase
(`history.md` "Erasure file"; the restore reads it, `recovery.md`): it is not a backup file and the backup never touches it,
but it must be copied wherever the backups are copied. The command first waits for a healthy server (bounded, 60 s) instead of failing on a starting
one. No password is in any command line or environment: each tool gets a passfile that exists only while it runs. On
success it prints the manifest path and the dump size; exit code 1 on failure.

## Restore check

Proves a backup restores and equals what was backed up, without touching the real stack. From the repository root:

`$manifest = Join-Path $backups 'af-<UTC stamp>-<8 hex>.manifest.json'`

`node factory/deploy/backup/restore-check.ts --manifest $manifest`

The manifest file name must be exactly `af-<UTC stamp>-<8 hex>.manifest.json` (a `.partial` file or an older name
without the hex part is refused). The scratch project is named `af-restore-check-<hex>`; the `--prefix` argument followed by a name replaces the
`af-restore-check` part, as a separate run of the same command with that argument added. The command verifies the manifest, the dump and the checksum file by content, starts
a scratch server (own project `af-restore-check-<hex>`, own throw-away secrets in a temporary directory, a free
loopback port), restores into it, compares the server image and major version, row counts and foreign keys (a key the
backup recorded as NOT VALID may restore NOT VALID; one recorded valid must restore valid), runs the migrations to head over
the restored database (the recorded history must match the migration files), and removes the scratch server
and its volume and network whatever happened. Everything it creates carries the label `af.run=<hex>` and removal
selects only by that label, so nothing else on the machine can be removed. It takes about 40 seconds. Exit code 0
means all matched; 1 lists the differences or errors; 2 means a usage error.

The check also covers the tables of the applied migrations: row counts and foreign keys are compared per table, so
a backup of a migrated database is proven table by table. A backup with a `temporal` section is checked the same way for
each Temporal database: its dump and checksum by content, the restore into the scratch server's empty Temporal
databases (as `af_temporal`, with the owner of every object checked), and the row counts.

The check applies the newest emergency-erase list to the restored database, with the same function as `restore.ts`, and fails
when a listed row stays readable, a manifest beside the one checked carries a list that cannot be read, or the erasure file
`af-erasures.json` beside the manifest exists and cannot be read (`recovery.md`, "Erased text and a restore"); it asks no
live stack.

The check does not prove artifact checksums (a backup holds no artifact files yet, see `database.md`) and does not run
the reconciliation with Temporal (it needs a running Temporal server; it is an operator step in `recovery.md`).

## Restore

Restoring goes into a new project `agent-factory-restored-<hex>` and never destroys the old data. From the repository
root, with `$manifest` set as above:

`npm --prefix factory run restore -- --manifest $manifest --secrets $secrets`

A backup with a `temporal` section is restored into the new project's Temporal databases too, and their row counts are
compared with the manifest, as the restore check does (same image, row counts, foreign keys and Temporal ownership
checks); the migrations to head are not run by this command, they are a step of the switch-over. It picks a free loopback port itself; to choose one, run the same command with `--port` and a port number added at the end. The
whole procedure, including the manual switch-over, is in `recovery.md`. It also reads the erasure file beside the manifest
(and `--erasure-file` followed by a path reads another one); a file that exists and cannot be read stops the restore.

## Tests

`npm --prefix factory test` runs the integration tests, each file with its own disposable stack named `af-test-<random>`
(a random project name, removed also on failure; every cleanup is registered before its resource is created). Every
resource of a test run (container, volume, network) carries the label `af.run=<fresh run id>`, and the one function that
removes anything, `removeOwned` in `factory/deploy/lib.ts`, selects by that label only: a project, container or volume
is never removed for being named like a test's or being found next to it. `factory/tests/removal-guard.test.ts` fails
when any other file under `factory/` holds a removal command (the words of a pure classifier, never run, are not listed in the test: the line
that holds them ends with the comment `// removal-guard: data-only`, which lifts the shell-text rule for that line only). `factory/tests/first-start.test.ts` covers the first
start (no password in any process, no trust rule ever written, wrapper started as documented), and
`factory/tests/verify-init.test.ts` covers `verify-init.ts` against a real database with a table of deliberate
breakages. `factory/tests/temporal-bootstrap.test.ts` covers the Temporal role and databases: the isolation in both
directions, the bootstrap command run twice and its repair of drift. `factory/tests/volume-identity.test.ts` runs every command of this document and of `recovery.md` that
mounts or removes the data volume against a same-name volume that compose did not make: each must refuse and leave it
whole. `factory/tests/docs-commands.test.ts` runs the emergency volume copy of `recovery.md` (existing name, full disk,
interruption, unprotected directory), and `factory/tests/upgrade-rehearsal.test.ts` the upgrade, rollback and
restart-loop procedures described above. `factory/tests/proxy-certs.test.ts` covers the certificate command without Docker: a worker's key is never written into
the CA directory (`--out` is required), and the registry and allowlist follow issue and revoke.
`factory/tests/proxy.test.ts` starts the real proxy with certificates made by
the documented command (in a temporary directory, deleted afterwards) and checks `security.md` S6 against it: a
connection without a certificate and one with a certificate of another CA are refused; a certificate of the CA that the
command did not issue (an id not in the allowlist) is refused every call, and an id that was revoked is refused after the
proxy is started again, while the other worker still works; a worker certificate cannot call other methods than the
allowlist (a table of calls); a worker certificate runs an
activity of its own queue to its end through the proxy (the workflow worker on the loopback port, the activity worker
through the proxy) and is refused `StartWorkflowExecution`, `UpdateWorkflowExecution`, `PollWorkflowTaskQueue` and
`RespondWorkflowTaskCompleted`, while the same calls of the owner on the loopback port are answered by the server (the
controls that show the refusal comes from the proxy, which also names the identity and method in its log); a workflow
on the queue `control` runs with no activity task on any queue (D28); the API answers over TLS through the proxy and
on no other address. A file
shares one started server across its tests where they do not change it; `streams.test.ts` needs no docker and uses an
injected clock, so nothing waits in real time. `npm --prefix factory run typecheck` checks the types. From the root,
`bun test tests/factory-isolation.test.ts` checks that the factory package does not reach into the product code.

## Not covered

- A schedule: backups run only when someone runs the command. No Task Scheduler entry exists.
- Encryption of backups and of the secrets directory (the secrets are protected by Windows file rights only).
- An off-host copy: backups and secrets are on the same machine and the same disk as the data.
- Retention: old backups are never deleted.
- Temporal workers and the application's workflows: not part of this package. The Temporal server, its schema step and
  its Postgres side are covered ("Temporal server", "Adding Temporal to an existing installation" and "Temporal in
  backup and recovery").
- The TLS proxy: no revocation list (a revoked id is refused from the next proxy start; a listed id works until its
  certificate expires; replacing the CA ends all), no rate limit, no filtering by task queue name (it sees identity and
  method only; not needed with one machine), and no native Linux Docker setup (the container reaches the
  loopback-bound API through `host.docker.internal`, which is the host loopback only on Docker Desktop). The firewall
  rule for the external address is the operator's.
- Reboot and Docker restart behaviour of the Postgres container alone: not tested. The Temporal stack's restart and
  reboot cases are tested ("Temporal server").
