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
(`bridge`: backup path and time), and `snapshot`, the size and modification time of every file in `~/.raf` at the end of
the migration (without the lock, the note itself and temporary files). `moveDataHome` writes it into the staging folder,
so `~/.raf` never exists without it.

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
   the link `~/.agent-rig` to `~/.raf` (a directory junction on Windows, no privilege needed; a symlink elsewhere). Files
   the old folder got after the copy (new session records, exec runs that had not ended) are copied into `~/.raf`
   where `~/.raf` has no such file; nothing is overwritten.
   - Rename still failing: nothing changed there, result `bridge: "pending"` with the reason and a progress event
     `data-bridge-pending`; `~/.raf` is complete, raf already uses it. Rerun `raf install` once the program lets go.
   - Link failing: the old folder is renamed back, the command fails; `~/.raf` stays complete, a rerun retries.
6. The snapshot of `~/.raf` is written into the note.

Between the rename and the link (two calls in a row) a program that opens a path under `~/.agent-rig` fails once. A
program that holds a file open across the rename keeps writing into the backup folder; the rename failing on Windows
for exactly that reason is the case above.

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
   `raf` goes, the old `rig` returns). `settings.json` is restored whole: a change Claude Code made to it since the
   migration is lost, so roll back right after a failed migration, not later.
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
step makes a plain folder. `tests/rules/rule-commands.test.ts`: the shipped rule texts and the generated rules say
`raf session run` and never name a `rig` command.
