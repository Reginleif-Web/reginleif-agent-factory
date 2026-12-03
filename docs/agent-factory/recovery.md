# Recovery of the Agent Factory database

What to do when the database is lost or damaged, and what is lost; the last section is for the factory's processes and
machines (a process gave up, a machine is silent, a stop order is not confirmed, and the like), with the everyday commands
in `operations.md`. Installation and backup commands are in
`deployment.md`, whose first section also says how to read the commands. They are Windows PowerShell 5.1 commands, run
one after the other in one window from the repository root, and can be pasted as they stand once the placeholders are
filled in. Set these variables first (replace the whole `<...>`, keep the single quotes; paths are absolute):

`$secrets = '<secrets dir>'` and `$backups = '<backups dir>'` are the directories of `deployment.md`.

`$manifest = Join-Path $backups 'af-<stamp>.manifest.json'`, where `<stamp>` is the `<UTC stamp>-<8 hex>` part of the
backup name (the UTC time as `yyyyMMddTHHmmssZ`, a dash, 8 hex digits).

`$hex = '<hex>'` is the 12 hex digits of the restored project's name, known after step 2.

`$env:AF_SECRETS_DIR = $secrets` is needed by every `docker compose` command below.

`$proveVolume = { param($p) $n = $p + '_pgdata'; $all = docker volume ls -q --filter "name=$n"; if ($LASTEXITCODE -ne 0) { throw "refusing: docker could not list volumes, $n is unchecked" }; if (@($all) -contains $n) { $j = docker volume inspect --format '{{json .Labels}}' $n; if ($LASTEXITCODE -ne 0) { throw "refusing: docker could not inspect volume $n" }; $l = $j | ConvertFrom-Json; if ($null -eq $l -or $l.'com.docker.compose.project' -ne $p -or $l.'com.docker.compose.volume' -ne 'pgdata') { throw "refusing: volume $n is not made by compose project $p" } }; $global:LASTEXITCODE = 0 }`

The proof that a data volume is the stack's own (the same line is in `deployment.md`, which explains it). A volume of
that name that compose of that project did not make stops the line with `refusing`. Every command below that brings a
project up, mounts the data volume or removes it starts with `& $proveVolume '<project>'` on the same line, followed
by `;` and the command: a line pasted on its own stops only itself.

`$protectedDir = { param($d) $null = node factory/deploy/setup-secrets.ts --check-access $d; if ($LASTEXITCODE -ne 0) { throw "refusing: $d is not a protected directory" }; $global:LASTEXITCODE = 0 }`

The proof that a directory that will hold a copy of the database is protected like the secrets directory (the same line
is in `deployment.md`, which explains it).

## What a restore loses

Everything written after the backup that is restored: rows, new accounts' grants made after it, and any change made
with the application between the backup and the failure. A backup is a point in time, there is no continuous archive
(no WAL shipping), so the loss is as old as the newest backup. Take a backup before any risky change.

The application dump holds the application database only; the two Temporal databases are dumped next to it, as their own
files of the same backup (`deployment.md` "Temporal in backup and recovery", which also says what is lost between the
two). Neither holds the roles and their passwords (these live in the cluster) or the secrets directory. Roles and the
empty databases come from a fresh start of the stack (init), with the passwords in the secrets directory. If those secret files are gone too, a new set is made with `setup-secrets.ts` on an
empty directory, and the applications must receive the new passwords.

## Erased text and a restore

A backup taken before an emergency erase (`history.md`) still holds the erased text. A restore must never bring it back, so
every path that writes history rows back from a backup (`restore.ts`, and the restore check, which shares its pipeline in
`factory/deploy/backup/restore-check.ts`, `completeRestore`) applies the newest erase list after the comparison with the
manifest and then proves that every listed row is blank with its tombstone; a list that cannot be read, or applied, or a row
that stays readable, fails the restore and `restore.ts` removes the new project, so nothing is served. The list only grows, so
the newest list is the union of four sources:

- the list inside the dump being restored (the table `history_erase_list`, which every backup holds);
- the erasure file `af-erasures.json` in the backups directory, the one next to the manifest being restored (`history.md`
  "Erasure file"): the API writes every emergency erasure there before it reports it done, so it also holds an erasure made
  after the newest backup. A file that exists and cannot be read stops the restore (the output names the file; repair or
  move it, never restore past it). `--erasure-file` followed by a file name reads that file instead (for a backup that was
  copied away from its directory, together with its erasure file); a file named there that does not exist stops the restore.
  Without `--erasure-file` and without the file, the restore prints a `note:` line;
- the list that every finished backup carries in its manifest (`eraseList`: ids, reasons and who erased, never text), read from
  every manifest in the directory of the backup being restored, so an old backup is blanked by the lists of the newer ones
  beside it (a backup made before this field existed carries none and is covered only by the other two sources);
- the list of the live stack that the restore replaces: the stack `agent-factory` is asked by default (a stack that is not
  running is a `note:` line in the output, not a failure); `--live-project` followed by a compose project name names another one, and a project
  named there must be readable or the restore stops.

Text erased after the newest backup of the directory, with the live database gone too, is in the erasure file, so a restore
from an older backup keeps it blank. What no source holds cannot be applied: an erasure whose file was lost with the
backups, or a backups directory copied elsewhere without `af-erasures.json`. Keep the file with the backups wherever they
are copied; it holds ids, reasons and who erased, never text. The API refuses to erase while it has no `AF_BACKUPS_DIR`
(`deployment.md` "Starting the API"), so no erasure is made without the file.

## Before relying on a backup

Run the restore check on it (`deployment.md` "Restore check"). Exit 0 means the files match their checksums, the dump
restores into a clean server (the Temporal dumps as `af_temporal`, so every Temporal object has its live owner), the row
counts, foreign keys and server image equal those recorded at backup time, and the migrations run to head over the
restored database. It does not check artifact files (a backup holds none yet) and does not reconcile with Temporal;
that is step 4 below. The newest backup is checked right after it is
taken, and again before a real restore. Check the secrets directory too, without changing it:

`node factory/deploy/setup-secrets.ts --check $secrets`

It prints `secrets ready` and exits 0 only when the directory holds all seven valid secret files, open to the current
user, SYSTEM and Administrators only, in a place that cannot be committed (a git-ignored path inside a checkout is
accepted); otherwise it prints `secrets NOT ready` with the problems and exits 1. A wrong command line, here and in
every command of this document, exits 2 with a `usage:` line. `restore.ts` runs this same check before anything else
and stops with `secrets are not ready: <problem>` (exit 1) without touching Docker when the directory fails it.

## Restoring into a new project

Rule: recovery never destroys the old data before the replacement is proven. The restore goes into a NEW project (its
own container, volume `<project>_pgdata` and network), is verified there, and only then is it switched to. The old
volume stays until a person removes it. No command below carries a password: `restore.ts` reads the secret files and
uses a passfile that exists only while the command runs.

1. Check the backup:

   `node factory/deploy/backup/restore-check.ts --manifest $manifest`
2. Restore into the new project:

   `npm --prefix factory run restore -- --manifest $manifest --secrets $secrets`

   The project name is generated, `agent-factory-restored-<hex>` (12 random hex digits); it cannot be chosen, so it
   never names an existing project, and the command refuses when any container, volume or network of that name
   exists. The loopback port is a free one; to choose it, run the same command with `--port` and a port number added at the end.
   To read the erase list of another live project than `agent-factory`, add `--live-project` and that project's name at the end of the same command. To read the erasure file from a place other than the manifest's directory, add `--erasure-file` and its path.
   The paths must be absolute, because npm runs the script inside `factory/`. The command verifies the checksum file and the
   manifest by content, starts the new project from an empty volume (init creates the roles and empty databases, the
   Temporal ones included), restores the dump with `pg_restore --exit-on-error` (an object that already exists stops
   it), restores the Temporal dumps of the backup into the empty Temporal databases the same way, as `af_temporal`,
   re-applies the database-level rights that a dump does not carry, and compares row counts, foreign keys and server image
   with the manifest (and the row counts and the owner of every Temporal table). It then applies the newest emergency-erase
   list (`history.md` "Emergency erase") and proves that no listed row is still readable; it cannot succeed without that
   (see "Erased text and a restore" below). It does not run the migrations; see
   step 4. On
   success it prints `restored and verified in project agent-factory-restored-<hex> (loopback port <n>); the old stack
   was not touched` and keeps the project running. On failure it removes only what carries its own run label and
   prints the problems; exit code 1 (2 on a usage error). It never touches the old stack. Write the project name down
   and set `$hex` (see the top): the next steps need it.
3. Judge the result yourself, connecting to the new project's port with each account if wished (passfile, never a
   password in a command line: `docker exec` the container and use `PGPASSFILE`, as `restore.ts` does). The new
   container is `agent-factory-restored-<hex>-postgres-1`.
4. Switch over. This is manual and nothing in the repository does it for you. Stop the applications, then stop the old
   stack (`stop`, NOT `down -v`), and wait until the daemon has recorded the stop. Without the wait the port 55432 may
   still be held and the next start can be silently lost (`deployment.md` "Stop and start"):

   `docker compose -p agent-factory -f factory/deploy/compose.yml stop`

   `docker wait agent-factory-postgres-1`

   The restored container is still bound to its random port. Recreate it on the real port from the same volume (the
   volume `agent-factory-restored-<hex>_pgdata` and its data are kept). Give the same two compose files and the run
   id (the `<hex>` of the project name) that `restore.ts` used, so that the configuration matches the existing volume
   and network; with `compose.yml` alone compose stops to ask whether to recreate the volume ("data will be lost"),
   and a `y` there destroys the restored data:

   `$env:AF_RUN_ID = $hex; $env:AF_PG_PORT = '55432'`

   `& $proveVolume "agent-factory-restored-$hex"; docker compose -p "agent-factory-restored-$hex" -f factory/deploy/compose.yml -f factory/deploy/compose.run.yml up -d postgres`

   Wait until this prints `healthy` (run it again until it does), and point the applications at `127.0.0.1:55432`:

   `docker inspect --format '{{.State.Health.Status}}' "agent-factory-restored-$hex-postgres-1"`

   If the backup is older than the code, bring the schema to head with the stack's own migration command (the restore
   check proved that this works on this backup): with `$env:AF_SECRETS_DIR = $secrets` set, `node factory/db/migrate.ts`
   prints `applied <name>` for each step it takes.

   Then reconcile the restored Temporal state with the application tables (`database.md` "The Temporal databases") and
   only then bring the Temporal server up in this project (the order of the Temporal part of a recovery is in "Temporal
   server" below). Naming the service `temporal` starts the schema step
   first, which waits for the database and moves the restored schema forward if the backup was older than the images:

   `& $proveVolume "agent-factory-restored-$hex"; docker compose -p "agent-factory-restored-$hex" -f factory/deploy/compose.yml -f factory/deploy/compose.run.yml up -d temporal`

   From now on the project is `agent-factory-restored-<hex>`: every later command that names `agent-factory` (stop,
   start, `down`, and `backup.ts --project agent-factory`) must name this project instead, for example

   `node factory/deploy/backup/backup.ts --target $backups --project "agent-factory-restored-$hex"`

   A later `up -d` of this project needs the same `AF_RUN_ID` and both compose files as above. This sequence (a labelled
   project stopped, then recreated with the other port) was run on a scratch project (container recreated on the other
   port, same volume, no prompt); it was not run on a restored project of the real stack.
5. Remove the old volume only when satisfied, later and by hand, after taking the old stack down (the old stack is
   not labelled, so `AF_RUN_ID` does not matter for these lines):

   `docker compose -p agent-factory -f factory/deploy/compose.yml down`

   `& $proveVolume 'agent-factory'; docker volume rm agent-factory_pgdata`

   The proof comes first: a volume of that name that compose did not make is someone else's and is not removed.
   Nothing in the procedure does this.

`restore.ts` replaces the fragile manual steps of an earlier version (dropping the database and piping the dump through
`docker exec` with a password). Its behaviour is proven end to end by `factory/tests/recovery.test.ts`: a stack with
tables, rows, a foreign key, a vector column and rights for every account is backed up and restored into a new project;
all five application accounts then behave exactly as before, the old stack is unchanged, a taken project name is
refused with nothing created, and a damaged or unfinished backup is refused before anything is created. The check on a
damaged backup (dump, checksum file, manifest) is also covered by `backup.test.ts` and `streams.test.ts`. The
new-project procedure and the switch-over were not run on the real stack with tables (its database was empty), and
`restore.ts` was never run against the real stack at all; steps 4 and 5 were checked against the code only.

## Server does not come back

- Container stopped by hand (including `docker kill`): wait until the daemon has recorded the stop, then start (a start
  in the window before that is silently lost, `deployment.md` "Stop and start"):

  `docker wait agent-factory-postgres-1`

  `docker start agent-factory-postgres-1`

  `docker inspect --format '{{.State.Status}}' agent-factory-postgres-1` must print `running`.
- Container crashed: the restart policy restarts it; look at `docker logs agent-factory-postgres-1` if it loops. When
  the log says `refusing to start`, the data directory has no record of a completed initialisation: see `deployment.md`
  "A start that refuses" (it is not a crash, and a restart will not change it).
- Data volume intact but the server refuses to start: do not delete the volume. Stop the container (it must not write
  while copied) and wait for the stop, then copy the volume read-only into an existing, protected directory, written
  once as `$copy = '<volume copy dir>'`. The copy holds the whole database, so the directory must be protected like the
  backups directory: restrict it with the `icacls` command of `deployment.md` "Backup" (with `$copy` in place of
  `$backups`); the copy command below checks it and refuses otherwise:

  `docker stop agent-factory-postgres-1`

  `docker wait agent-factory-postgres-1`

  The copy goes to a new file whose name is made now (time and a random part):

  `$name = 'pgdata-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.tgz'`

  The one command below does four things in this order, and stops at the first that fails. It checks that `$copy` is
  protected (`$protectedDir`). It checks that the volume is the stack's own (`$proveVolume`): a same-name volume that
  compose did not make is not copied. Inside the container the shell then writes to `<name>.part`, with no-overwrite
  (`set -C`), and only a finished archive that reads back as a whole (`tar -t`) is renamed to its final name, without
  replacing a file (`mv -n`); the name is printed only then. An interrupted copy (Ctrl+C, the container stopped), a full
  disk or a failed write leaves no `.tgz` and removes its `.part` file and exits non-zero; no half archive is ever
  presented as the result. (Only a kill that gives the shell no chance to react, such as a power loss, can leave a
  `.part` file; it is never a copy, delete it by hand.)

  `& $protectedDir $copy; & $proveVolume 'agent-factory'; docker run --rm -e NAME=$name -v agent-factory_pgdata:/d:ro -v "${copy}:/o" alpine sh -c 'set -C; f() { kill $p 2>/dev/null; rm -f /o/$NAME.part; }; g() { exit 1; }; [ ! -e /o/$NAME ] || exit 1; trap f EXIT; trap g INT TERM HUP; tar -C /d -czf - . > /o/$NAME.part & p=$!; wait $p && tar -tzf /o/$NAME.part > /dev/null && mv -n /o/$NAME.part /o/$NAME && [ ! -e /o/$NAME.part ] && echo $NAME'`

  It prints the name of the file and nothing else on success; then go to the restore above. (The copy command names no
  password.) The image `alpine` is pulled when absent.

## Decision Registry

The registry (`factory/registry/`) keeps its records, links, inquiries and embeddings in the application database, so a
restore (above) brings all of it back as of the backup. Nothing of the registry lives outside the database except the
embedding model, which is a separate container (`deployment.md`, "Embedder container").

What is lost and how it comes back:

- Records, links, inquiries and verdicts written after the newest backup are lost with everything else; only a new entry
  restores them.- The embedder container holds no data. If it is lost, its image is rebuilt and started from the staged model files with
  the commands of `deployment.md`; the files are checked by SHA-256 on every start, so a damaged copy refuses to start
  instead of producing wrong vectors. The stored vectors are not affected.
- A vector exists per record and per model version (`registry_embeddings`, 1024 dimensions, one row for each pair) and
  is in the dump with its record, so a restored record has the vectors it had at the backup.

Re-embedding after a model change. The search reads only the vectors of the model version named by the setting
`registry.embeddingModel` (default: the pinned revision `5617a9f61b028005a4858fdac845db406aefb181`). When the model or
its revision changes, the old vectors stay in place and are never overwritten; the new ones are added beside them, so
the old version keeps working until the new one is complete. The client is `factory/registry/embedder-client.ts`:

- `reembedBatch(version, limit)` takes up to `limit` records that have a vector of another version and none of the
  target version, asks the embedder for them and writes the new rows, all in one transaction under one lock, so two
  runs cannot embed the same record twice. A response whose revision differs from the requested version, or whose
  vector count or size (1024) is wrong, is refused and nothing is written.
- `reembedAll(version, limit)` repeats batches until one returns 0.
- `startBackground(version, limit, intervalMs, { onError })` runs `reembedAll` again every interval and returns a
  function that stops it; an error goes to `onError` and the next interval tries again.
- The setting `registry.embeddingModel` is changed to the new version only when the pass is complete. Until then a
  search with the new version would find only the records already embedded.

The API process (`factory/api/main.ts`, deployment.md "Starting the API") starts `startBackground` when
`AF_EMBEDDER_URL` is set, so after a model change the pass runs by starting the API with that variable and, when the
setting `registry.embeddingModel` still holds the old version, `AF_EMBEDDER_TARGET_VERSION` set to the new one. Without
`AF_EMBEDDER_URL` the loop is not started and search stays degraded.

When search is down. The gate (`factory/registry/gate.ts`) answers a question before a person is asked. It waits for the
search at most `registry.gateTimeoutMs`. When the time runs out, or the check fails (database or embedder not
reachable), the gate lets the question through (fail open) and records the reason, `timeout` or `unavailable`, through
a local callback that does not need the database, so a registry that is down cannot stop the record of its own
failure. This is on purpose: a dead registry must not stop the work (G1, `governance.md`). The cost is that a question
that a recorded decision would have answered goes to the owner. The gate blocks (`pass: false`, with the records) only
when it finds an inquiry result without a verdict or with the verdict `applies`. Today the callback only writes a log
line; no row is stored, so the number of fail-open passes is read from the log.

Degraded search. When the embedder does not answer, a search does not fail. It still runs the full-text search in
Russian and English, marks the result `degraded: true`, and adds a trigram search as a fallback for typos
(`registry.trigramThreshold`, default 0.1846). Vector results are absent, so a question worded differently from the
record may find nothing: a degraded result is weaker, not wrong. The search returns to normal on the next call after
the embedder answers again; nothing has to be repaired.

## Not covered

No schedule, no encryption, no off-host copy of the backups or the secrets, no retention, no continuous archive, and no
copy of the Temporal server's own state beyond its two databases (the server keeps nothing else): see `deployment.md`
"Temporal in backup and recovery" and "Not covered".

## Temporal server

The server and its schema step are containers that hold no data; everything they need is in the two Temporal databases,
which are in the backup. So the recovery of the Temporal part is the order below, and each step waits for the one before:

1. PostgreSQL is restored and healthy (the sections above). The Temporal role and the two empty databases come from init,
   the dumps from `restore.ts`.
2. The schema step (`temporal-setup`) runs. It is forward only: it creates a missing schema, and applies only the
   versions the restored database does not have. It never goes back, so a backup taken under an older image is brought up
   to the image's schema, and a backup taken under a newer one is not started by an older image (use the image of the
   backup's minor version or later).
3. The server (`temporal`) starts and becomes healthy. `numHistoryShards` must be the value the cluster was built with
   (`deployment.md` "Temporal server"); the restored data does not work with another one.
4. Workers and the API start last: they connect to the server. The namespaces are rows of the restored database, so
   they come back with it (the stack itself creates none).

The workflows that were running at the time of the backup resume from their history in the restored database; what
happened after the backup is lost with the rest of the data written after it (see "What a restore loses").

The same holds after a Temporal persistence outage without a restore: a workflow does not resume at the moment the
database answers if an activity finished during the outage and its result could not be recorded. That activity ends by
its `S`, `C` or `H` timeout and then retries or blocks the task as for any other failure (`temporal.md` scenario C, item
5). The longest of these values is how long the operator waits.

## TLS proxy and worker certificates

The proxy keeps no data. Its files are in the secrets directory (`proxy`), which is not in the backup (`deployment.md`
"Not covered"): a lost directory means a new CA and new worker certificates, not a restore.

- A leaked worker key: revoke its id (`npm --prefix factory run proxy-certs -- revoke --dir "$secrets/proxy" --id worker-1`, with the leaked worker's id in place of `worker-1`),
  then start the proxy again with `--force-recreate` (the revoke takes effect at that start and also drops the open
  connections), and issue a new certificate under a new id to a new `--out` directory. An id is never issued again.
- A leaked `ca.key`: nothing short of replacing the CA helps; make the CA, the server certificate and every worker
  certificate again and start the proxy again (`deployment.md` "TLS proxy", "Revoking").
- A CA made before the allowlist existed: the proxy refuses to start until `proxy-certs -- allowlist --dir "$secrets/proxy"`
  has written `workers.allow`; it lists the ids issued since the registry began.
- There is no revocation list and no network-level guard beyond this: the loopback Temporal port and the UI are open to
  any process of the same Windows user (`security.md` T8).

## When the factory's processes or machines do not run

The cases a person meets after install: each has the symptom the owner sees, the cause, and what to type. The commands of
the factory are in `operations.md`; the factory folder below is `~/.raf/factory`. `raf factory status` is the first look in
every case.

### A process gave up

- **Symptom.** `raf factory status` shows `supervisor.phase` `gave-up` or `dependencies-unavailable`, or a name in
  `supervisor.gaveUp` (`api`, `control` or `executor`); or `supervisor.phase` `lost`. No notice reaches the owner for this.
- **Cause.** `gave-up`: the process failed to start, or ended within two minutes, five times in a row. The usual reasons are
  settings the Control Worker needs and finds unset (it names them all and exits 2), a bad `server.json`, a missing
  secret file, or a broken `worker.json`. `dependencies-unavailable`: Docker or the database containers were not healthy
  for 30 minutes (next case). `lost`: the supervisor was killed or the machine went down.
- **What to do.** Read why, fix it, then start again; a start is the only thing that makes the supervisor try a given-up
  process again.

  `raf factory diagnose`

  The last bytes of each process's error output are in the factory folder: `api.stderr`, `control.stderr`,
  `executor.stderr`; the supervisor's own report, with the last error per process, is `supervisor-report.json`.

  `raf factory start`

  Then `raf factory status` again: the process is running and its name is gone from `supervisor.gaveUp`.

### Docker or the database is down at logon

- **Symptom.** After the machine started, `raf factory status` shows `supervisor.phase` `waiting-dependencies` with
  `supervisor.waiting` naming `docker`, `postgres` or `temporal`; after 30 minutes `dependencies-unavailable`. On a pending
  server setup, `setup.supervisor` stays `pending`, then `gave-up`.
- **Cause.** Docker Desktop did not start (it needs the user's logon and can take minutes), or a container is stopped or
  unhealthy. The supervisor starts nothing until `docker info` answers and both containers are `healthy`, so nothing is
  half started.
- **What to do.** Start Docker Desktop and wait until this answers:

  `docker info --format '{{.ServerVersion}}'`

  Check the two containers; each must print `healthy`:

  `docker inspect --format '{{.State.Health.Status}}' agent-factory-postgres-1`

  `docker inspect --format '{{.State.Health.Status}}' agent-factory-temporal-1`

  A container that is stopped, or a data volume that does not come up, is the case "Server does not come back" above (stop
  and start commands, and the one for a database that refuses to start). While the supervisor is still waiting it
  continues by itself once they are healthy; after `dependencies-unavailable` or `gave-up` run `raf factory start`.

### A machine is silent

- **Symptom.** The notice `worker_offline` for that machine (one per outage); its running tasks become BLOCKED with the
  block kind `execution` once the worker's heartbeat times out. When the machine answers again the notice resolves by itself.
- **Cause.** The machine is off, asleep or off the network, or its worker ended or gave up.
- **What to do.** On that machine:

  `raf factory status`

  `raf factory diagnose`

  If `executor` is not running, `raf factory start`. When the machine cannot be reached at all, nothing is lost in the
  database: the runs it had are found again when it returns, and until then they live only up to their time limit.
  If a stop was ordered meanwhile, see the next case.

### A stop order is not confirmed

- **Symptom.** After a stop of one agent or of everything (the notices `critical_reaction` or `stop_all`), a `stop_run`
  order stays open: the audit row `worker.stop_run` that closes it does not appear. Or `raf factory stop` fails with
  "still running after the stop".
- **Cause.** The worker did not confirm: its machine is silent, or its process is stuck. After `stop.orderSeconds` the
  Control Worker ends the run itself through the runner's stop request file, but only for a run on its own machine (the
  folder is on its disk). A run on another machine is never touched from here: its order stays open (`sent`, and still
  handed out after the retry limit) and that machine's next heartbeat carries it out, so a machine that was offline gets
  the order when it is back; until then the run stays alive until its time limit, with no new right and no outward action
  (the suspension already closed those).
- **What to do.** On the machine that holds the run, kill its agents with the host stop; a worker that starts executes its
  pending stop orders before anything else:

  `raf factory stop --kill-agents`

  `raf factory start`

  When `stop` still names a process that will not end, take its pid from `raf factory status` and end that one process by
  pid (never by program name, which would also end other sessions' processes): `Stop-Process -Id 4242`, with the pid from
  the status.

### The chief engineer's adapter is broken

- **Symptom.** One `infrastructure_unavailable` notice with the dedup key `infrastructure_unavailable:chief-engineer-adapter`
  (governance.md G19); blocked tasks and agents' requests wait. A chief engineer that is only away (a limit, an outage,
  suspended) gives no notice, so this one means the adapter cannot run at all.
- **Cause.** The adapter refused to start for a reason that repeating does not change: the environment checks fail (no
  `claude`, no allowed account, a full disk, a skewed clock), or a path or the model is not accepted. A wrong
  `chiefEngineer.model`, a missing `claude` block or a bad `worker.json` is caught earlier: the Control Worker does not start
  and names the problem.
- **What to do.** On the server machine:

  `raf factory diagnose`

  Fix what it names (disk, clock) and what the notice says; check that `~/.raf/factory/worker.json` has a `claude` block
  and that `chiefEngineer.model` is in its `allowedModels`. A change of `worker.json` or of a setting is read at start:

  `raf factory stop`

  `raf factory start`

  The first start that works resolves the notice by itself; the run that was refused is started again, not repeated.

### A join code expired

- **Symptom.** `raf factory install --join` answers that the server refused the code: wrong, already used or expired. A
  code is good for one hour and one join.
- **Cause.** The hour passed, the code was used, or it was mistyped.
- **What to do.** On the server, ask again for the same machine name; the name gets a new code on the same row and the old
  code stops working:

  `raf factory machine add 'berlin-pc'`

  Then on the new machine, with the new code typed at the hidden prompt:

  `raf factory install --join`

  A machine name that has already joined is refused (`machine_exists`): that machine is in, nothing to repeat. If the answer
  says the worker token could not be written to the credential store, the join is lost with its code: add the machine again
  the same way.

### The owner token was not seen

- **Symptom.** The owner token is not at hand: the install answer was not read, or the status was run in a script.
- **Cause.** The token is shown once and never stored in a log, a file, an environment or a command line. Two places show
  it: the answer of `raf factory install --server` that created the owner, and, when the database was not up then, the
  first `raf factory status` after the supervisor finished the setup.
- **What to do.** If the install answered `provisioning.status` `pending`, run the status once and copy
  `setup.ownerToken` at once:

  `raf factory status`

  If `setup.ownerTokenError` is there, the credential store could not hand the token over and it is still kept: run the
  status again. If the token was shown and is lost, issue a new one on the server (below).
- **A lost token is replaced on the server.** Run on the server machine only (the command is refused anywhere else, and with
  no release installed):

  `raf factory owner token`

  Before it revokes anything the command shows how many owner tokens it will revoke and when each was created (never a
  secret) and asks you to type the owner's name: this is the second press of the operation (the owner's decision of 1 Dec).
  A wrong name changes nothing, with no terminal the command refuses and changes nothing, and no flag skips the question.
  The answer has `token`, the new owner token, **shown once**: copy it into a password manager at once. The command revokes
  every live token of the owner first (a token that was only mislaid stops working too), so a token held by a script or a
  device of the owner has to be replaced with the new one. It writes the audit row `owner.token_reissue` and raises the owner
  notice `owner_token_issued` once per run; neither holds the secret. Running it again revokes the token it just issued and
  shows another. Repeating `install --server` makes no second owner and prints none. If the database is not up the command
  says so and changes nothing; run it again once `raf factory status` shows the stack running. The token is never in a log,
  a file, an environment or a command line; do not work around it by hand in the database.

### A backup must be restored

The database restore is above and in `deployment.md`: read "What a restore loses" and "Before relying on a backup", then
follow "Restoring into a new project" (a restore always goes into a new project and the old data stays until the new one is
proven). After it the processes must be started against the restored stack:

`raf factory start`
