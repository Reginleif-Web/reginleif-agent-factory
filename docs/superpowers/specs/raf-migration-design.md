# Migration of a station from Rig to raf

How `raf install` switches a machine that runs the installed Rig (`rig`, data in `~/.agent-rig`) to raf (`raf`, data in
`~/.raf`) without the owner entering anything again, without stopping running Claude sessions or the Telegram hub, and
with `raf` as the only visible change. The data folder and the general install are described in
`agent-rig-design.md`; this file is only about the switch. Code: `src/data-home.ts` (copy), `src/migration.ts` (the rest),
`src/commands/install.ts` (the commands).

## Principles

- Install keeps what the state records. The clone path is the checkout the install runs from. The hub path stays as the
  state records it; only `--hub <path>` replaces it. With no state and no `--hub` a dev install stops with a message: a
  path is never guessed from the clone's neighbours. A server install keeps both clones inside the data folder.
- Nothing is deleted. The old folder is renamed, not removed; the files outside the data folder that install rewrites
  are copied first.
- Programs that still write to the old name must not lose data and must not break: `~/.agent-rig` becomes a link to
  `~/.raf`.
- Every step is repeatable. A run killed anywhere leaves either the old state or a state the next run completes.
- It refuses before the first change when a step cannot be done safely.

## The layouts (`detectLayout`)

| Layout | `~/.raf` | `~/.agent-rig` | What `raf install` does |
|---|---|---|---|
| fresh | none | none | plain install |
| legacy-only | none | real folder | the whole migration |
| bridge-pending | has the migration note | real folder | rename and link (the earlier rename failed) |
| link-pending | has the migration note | none, backup exists | link only |
| bridged | exists | link to `~/.raf` | nothing for the migration |
| raf-only | exists | none | plain install |
| mismatch | exists without the note, or a link elsewhere, or a file | real folder, link or file | refuses |

The migration note is `~/.raf/migration.json`: the time of the move, whether the old folder was already replaced
(`bridge`: backup path and time), `snapshot`, the size and modification time of every file in `~/.raf` at the end of
the migration (without the lock, the note itself and temporary files), `copied`, what the copy took from the old folder
(per file: size and time of the old file and of the copy, when the copy was verified), and `written`, the hash of each file
outside the data folder as the install left it. `moveDataHome` writes it into the staging folder, so `~/.raf` never
exists without it. link-pending also covers a link that exists while the note still has no `bridge` (a run killed after the
link): the rerun finishes the carry-over and records the bridge.

## One live home per file

Rule: every file has exactly one live home at any moment, and no step overwrites a file that changed since its snapshot.

- Until the bridge is complete the live home is `~/.agent-rig`. `resolveDataRoot` returns `~/.agent-rig` while `~/.raf`
  has the note without a `bridge` and `~/.agent-rig` is still a real folder (bridge-pending); sessions, hooks, the hub and raf
  commands all keep writing there, so the data is never split. Only a finished bridge (the old folder renamed,
  `~/.agent-rig` a link to `~/.raf`, the note with `bridge`) switches the live home to `~/.raf`. The one exception is
  `raf install` itself: its own work (state, apply, commands) always goes to `~/.raf`, also on a rerun of a pending switch.
- The carry-over (`planCarry`, read-only) compares the old folder with `~/.raf` per file against `copied`. A file whose old
  copy is unchanged is left alone (`~/.raf` may hold the install's newer version). A file changed in the old folder only,
  or new there, is copied over `~/.raf` (the old folder is where the writers were, so it is the newer side); each copy is
  written under a temporary name, flushed to disk and renamed, so a kill never leaves a half file. A file changed on both
  sides with different bytes is a conflict, except an append-only log (below).
- Append-only logs (one list in code, `APPEND_ONLY_FILES`: `events.jsonl`, `update.log`) are written on both sides during a
  live migration: the old hub and old commands append to the old folder, the install appends its own events to `~/.raf`.
  When the old file and the `~/.raf` file both still start with the bytes the copy took, they are merged: the old side's
  bytes past the copied size, then `~/.raf`'s own appends, built under a temporary name, fsynced and renamed (redone if
  `~/.raf` grew meanwhile). If a prefix differs or a side got shorter (a rewrite or a trim, not an append), it is a
  conflict like any file. A rerun that finds the whole old file already at the start of the `~/.raf` file adds nothing.
  Readers: the hub keeps `events.offset`, the number of bytes of `events.jsonl` it has delivered (an offset past the end
  means the file shrank and it reads from the start); raf itself keeps no offset, and `update.log` has no reader. The old
  folder's offset file is the newer side and is carried as it is, and it counts bytes of the old file. With the old tail
  placed first, every byte up to the end of the old file sits where it was, so that offset points at the first event the
  hub has not delivered, and the install's own events follow it: none is skipped or delivered twice. The other order would
  put an offset that had passed the copied size into the middle of the install's events.
- A conflict found before the rename stops `raf install` with the files named and nothing changed: no rename, no link,
  `~/.agent-rig` stays the folder in use. Keeping one version (copying it over the other) makes a rerun pass, because equal
  bytes are not a conflict. A conflict that appears only after the link (a write in the last moment) leaves that file in the
  backup folder and is named in the result.- The carry-over runs again after the link, so what writers changed between the check and the rename is carried too; a file
  that a writer keeps open across the rename and writes into the backup afterwards is the case below, not covered.

## The steps of the migration (legacy-only)

1. Preflight: layout, backup name free (`~/.agent-rig.pre-raf` must not exist), paths resolved (state, `--hub`), hub
   folder exists. Any refusal ends the command with nothing changed.
2. Copy of the files outside the data folder into `~/.agent-rig/pre-raf-external` (so it travels with the old folder):
   `~/.claude/settings.json`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.claude/plugins/known_marketplaces.json`,
   and the commands `~/.local/bin/raf`, `rig` (`.cmd` on Windows). A manifest written last records which existed. A
   backup that already exists is never replaced: the first one is the state a rollback returns to.
3. Copy of `~/.agent-rig` to `~/.raf.moving`, byte-for-byte verification, the note, rename to `~/.raf` (under the lock
   of the old folder). Left behind on purpose: the lock and exec runs that have not ended.
4. The install proper in `~/.raf` under its lock: state (paths kept), `apply` (rewrites `settings.json`, both rule
   files, the generated rules, plugins, assets), the commands `raf` and `rig`.
5. After both locks are released, under the lock of `~/.raf`: rename `~/.agent-rig` to `~/.agent-rig.pre-raf` (up to 5
   attempts, 300 ms apart: a file held open by a running program makes the rename fail on Windows), then at once create
   the link `~/.agent-rig` to `~/.raf` (a directory junction on Windows, no privilege needed; a symlink elsewhere). Before
   the rename the two folders are compared (see "One live home per file"); after the link the files the old folder got or
   changed after the copy (new session records, exec runs that had not ended, files rewritten by running sessions) are
   carried into `~/.raf`, a file changed on both sides stops the step before the rename.
   - Rename still failing: nothing changed there, result `bridge: "pending"` with the reason and a progress event
     `data-bridge-pending`; `~/.raf` is complete, raf already uses it. Rerun `raf install` once the program lets go.
   - Link failing: the old folder is renamed back, the command fails; `~/.raf` stays complete, a rerun retries.
6. Before the bridge, the hash of every outside file as the install left it is written into the note (`written`, once: a
   rerun of a pending switch does not replace it). After the bridge the snapshot of `~/.raf` is written into the note.

Between the rename and the link (two calls in a row) a program that opens a path under `~/.agent-rig` fails once. A
program that holds a file open across the rename keeps writing into the backup folder; the rename failing on Windows
for exactly that reason is the case above.

## A pending bridge (`src/boot-bridge.ts`)

The rename of `~/.agent-rig` fails on Windows while a process holds a file in it. Two kinds of process do, and they are treated
differently:

- The hub (the telegram feature on): Rig can stop it and start it. The hub is found and stopped by its own process
  (`src/hub-process.ts`: `bun.exe` whose command line holds `hub\main.ts`), never by the state of its Scheduled Task: the task
  starts the hub and goes back to `Ready` while the hub keeps running, so `Stop-ScheduledTask` on it stops nothing. `assistedBridge`
  stops the task, kills every hub process by pid and waits until none is listed (10 polls of 500 ms on the injected clock), and
  refuses to start the bridge while one is alive (the step stays pending with the reason). Then it runs the bridge step alone
  (`completeBridge`, the same code the install ran: record the outside files, `bridgeLegacyHome`, snapshot), and starts the task
  again in a `finally` and waits until a hub process exists (20 polls of 500 ms), so the hub is never left stopped. A rename that
  still fails (the hub started again in the middle) repeats the stop once.
- Terminal relays of running Claude sessions: each holds `terminals/<id>.lock` (`{ pid, generation, argv }`) for the life of its
  session, and only the end of the session or a reboot releases it. `liveRelayHolders` lists the locks whose pid is alive and was
  created no later than the lock was written (a pid reused by a newer process is not the relay; with an unreadable process table every
  lock counts as held). When any is listed nothing is stopped (a hub stop could not help) and the pending reason names them.

Where it runs:

- `raf install` rerun (and the first run): after the plain bridge attempt, with the retries of `renameWithRetry`, came back
  pending, `assistedBridge` runs. `dataHome.pendingReason` and the `data-bridge-pending` progress event then say which sessions
  hold files, or that the hub could not be stopped or started. With no telegram feature and no relays the plain result stands, no
  second attempt.
- The restore task at logon, as the first step of `raf session restore`: `bridgeAtBoot`, see `station-autostart-design.md`, "The
  first step of the restore". A reboot has no relays, so the hub is the only holder. It never fails and reports one event, which the
  hub forwards (`migration-bridged`, or `migration-bridge-pending` with the reason). `link-pending` (the folder is already renamed,
  the link or the carry-over is missing) needs no hub stop and is finished directly.

## `raf install --check [--dev [--hub <path>]]`

Prints the layout, the resolved paths and where the hub path came from (`state`, `option`, `server`), and the list of
steps with their paths (backup of outside files, copy, apply with the files it rewrites, commands, rename, link,
carry-over). No lock, no write, no process except `git rev-parse`. Refuses (`install-check-refused`, exit 1) with every
reason in the message: mismatching layout, backup name taken, hub folder missing or unknown, the clone not a raf
checkout. `raf install` runs the same layout and backup checks first, and the hub folder check when it migrates.

## Rollback: `raf install --rollback`

1. Reads the note. Without it (or without a snapshot, which means the migration did not finish) it refuses.
2. Refuses, changing nothing, when any file in `~/.raf` is new or differs in size or time from the snapshot. That is
   data written after the migration (through the link or by raf), which the rollback would lose. It names the count and
   one example.
3. Removes the link, renames `~/.agent-rig.pre-raf` back to `~/.agent-rig` (retry as above; if it fails the link is put
   back). With a pending switch there is no link and no backup to move.
4. Restores from `pre-raf-external`: the four files and the commands; a file that did not exist before is removed (so
   `raf` goes, the old `rig` returns). A file is restored (or removed) only while its content is what the install wrote
   (`written`); a file that already has its original content is left alone. One that the owner or Claude Code changed (or
   removed) since is kept as it is, named in the result (`keptFiles` and the message), and the rest of the rollback goes on.
   A note without `written` keeps every file that differs from its original.
5. Releases the lock and removes `~/.raf`.

After a rollback the migration can be done again.

## Compatibility bridges and when they go

The link `~/.agent-rig` and the `rig` command are bridges, not part of the end state. They exist so sessions started
before the switch (their hooks and window module read `~/.agent-rig`), the running hub, and anything that types `rig`
keep working. They are removed together, by an explicit step that is not built yet. Condition: no Claude session that
started before the migration is still running, the hub runs the raf code and has been restarted since, nothing outside
raf still names `~/.agent-rig` or `rig` (hook commands, scripts, the owner's habits), and the owner agrees. The
removal then deletes the link and the `rig` shim; `~/.agent-rig.pre-raf` stays until the owner deletes it.

## Checks

`tests/raf-migration.test.ts` runs the owner's layout on a real temporary home: check mode (nothing changes; each
refusal), the migration (hub kept, link, backup, carried files, rules, commands, outside-file backup), a rerun, an old
process writing through the old name, a rename that fails twice or for good (including a really open file on Windows),
a link that cannot be made, the rollback and its refusal, and a mutation check that the same test fails when the link
step makes a plain folder. Also: a writer changing files after the copy keeps its changes, a file changed on both sides
stops with a conflict and changes nothing, the resolver stays on the old folder while the bridge is pending, a run killed
after the link is finished by the rerun, and the rollback keeps an outside file changed after the migration. Each was
mutation-checked (the carry skipping existing files, the conflict not stopping, the resolver preferring `~/.raf`, the
rollback restoring unconditionally). `tests/boot-bridge.test.ts` (real temporary home, fake hub that holds a file while its
process lives; its task is `Ready` throughout, as at the first real reboot, so only a kill by pid ends it): the boot step and an install rerun kill the hub's pids, bridge and start it, and wait for its process; a failing bridge still starts the hub;
a live relay is named and nothing is stopped; a stale lock or a reused pid holds nothing; mutation-checked (no kill, no wait, no
relay check). `tests/rules/rule-commands.test.ts`: the shipped rule texts and the generated rules say
`raf session run` and never name a `rig` command.
