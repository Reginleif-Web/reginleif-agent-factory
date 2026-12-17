# agent-rig: the harness for Claude Code and Codex as one application

The spec is living: it describes how the system works now and changes together with the decisions.

## Why

An agent's harness usually grows out of scattered hooks, rules and scripts in `~/.claude`. Such a set cannot be handed to
another person, has no history and has no single way to turn something on or off. The harness has to be deployable on an
Ubuntu server, updates have to arrive there by themselves, without manual work, and the user's personal rules must not be
lost along the way.

Success: the user's agent deploys everything from `INSTALL.md`, updates then arrive by themselves, features are switched
from Telegram, and the developer of `raf` works from a working copy of the same repository.

## Terms

- **Server:** the user's machine with Ubuntu 24.04. Mode `server`, auto-update on.
- **Development mode:** for those who develop `raf` itself on Windows with Git Bash: a working copy and working
  branches. Mode `dev`, no auto-update.
- **Hub:** the Telegram hub, the `claude-telegram-hub` repository. It is not the `raf` application.
- **Main files:** `~/.claude/CLAUDE.md`, `~/.claude/settings.json`, `~/.codex/AGENTS.md`.
- **Shared rules:** text for all agents, it lives in the `AGENTS.md` block.
- **Claude rules:** text for Claude only, it lives in the generated file.
- **`raf` entry:** a settings key, a hook entry, a plugin, an agent or skill file installed by `raf`.

## Goals

- One public repository `agent-rig` and the `raf` command: install, features, update, status.
- A base that works with Claude Code alone, and separate features on top of it.
- Personal rules and settings that do not end up in the repository and do not change on update.
- Auto-update on the server with rollback on failure.
- The hub as an add-on: its commands are passed to `raf`, `raf` events arrive in Telegram.
- English by default, Russian by one shared setting that `raf` owns and the hub follows.

## Non-goals

- Setting development rules. The goal is the harness; JS/TS conventions are only an optional feature.
- A permanent `raf` service. There must be nothing to crash.
- The hub working without `raf`: there is no point in the hub working apart from the rest.
- Per-project feature settings: features apply to the whole machine.
- Moving personal files to another machine and their backups.

## Parts and paths

| Part | What it is | Where |
|---|---|---|
| `raf` | A Bun/TS command with no permanent process | the `agent-rig` repository, called through `~/.local/bin/raf` (`rig` is kept as a compatibility alias: the same program) |
| `agent-rig` clone | Code, base, features | server: `~/.raf/repo`; developer: their own working copy |
| Hub clone | Hub code | server: `~/.raf/hub`; developer: their own working copy |
| Base | The same as a feature, but cannot be turned off | `<clone>/base/` |
| Features | Folders with a manifest, rules, hooks, skills | `<clone>/features/<name>/` |
| State | Mode, clone paths, enabled features, `raf` entries, bad commits, language | `~/.raf/state.json` |
| Generated rules | Claude rules, the file belongs to `raf` | `~/.raf/generated/CLAUDE.md` |
| Events | A file for the hub, format below | `~/.raf/events.jsonl` |
| Log | Output of cron runs | `~/.raf/update.log` |
| Sessions | One record per Claude Code session, written by the `SessionStart` and `SessionEnd` hooks | `~/.raf/sessions/<session_id>.json` |

Rig is the factory: they are installed together and the `factory` feature is always on. The server parts (PostgreSQL,
Temporal, the factory server) are optional; a Rig without them is the same Rig, just without a server. The factory hooks
are silent when the factory is not configured (no server address or key): no output, exit 0, Claude Code's own
permissions apply.

The data folder is `~/.raf`; factory releases are at `~/.raf/factory/releases`. Older installs used `~/.agent-rig`.
`raf install` moves it once: it copies the old folder to a staging folder `~/.raf.moving`, verifies every file (same
content) and only then renames the staging folder to `~/.raf`, so `~/.raf` exists only when complete. Nothing is
deleted. A second run is a no-op; an interrupted move restarts safely (the staging folder is rebuilt). While only the old
folder exists, `raf` reads and writes it: both names resolve to the same data. As the last step the old folder is renamed
to `~/.agent-rig.pre-raf` and `~/.agent-rig` becomes a link (a junction on Windows) to `~/.raf`, so sessions and the hub
that still write to the old name write into `~/.raf`; files the old folder got after the copy, and exec runs that had not
ended, are carried over. The steps, the preflight `raf install --check`, the rollback `raf install --rollback` and the
conditions for removing the link and the `rig` command: `raf-migration-design.md`.

Every path `raf` stores or compares has one form: forward slashes, also on Windows (`C:/Users/me/.claude/skills/x/SKILL.md`).
The file-system adapters, `joinPath`, the runtime (`home`, `resolvePath`), the clone and hub paths in `state.json` and the
`{{CLONE}}`, `{{HUB}}`, `{{HOME}}` and `{{PYTHON}}` substitutions all produce it. A `state.json` written by an older build
with backslashes is read in this form: its asset keys match the same files, nothing is duplicated or taken for foreign.
Only the `rig.cmd` shim keeps backslashes, because `cmd.exe` needs them.

Clone paths are stored in `state.json`, the code does not hard-code them. The remote address is taken from the clone's
`origin`, the branch is always `main`.

Hook commands in `settings.json` contain the absolute path to the clone and are built at `raf apply`, so a repeated
`apply` fixes them after a clone is moved. For example, on a server:
`python3 "/home/<user>/.raf/repo/base/hooks/compact_history.py"`.

Ready-made Python scripts stay on Python, so the machine needs Python 3. `raf` substitutes the interpreter: `python3` on
Linux, `python` on Windows. `raf check` verifies that the interpreter starts.

Hooks run straight from the clone. Claude Code looks for agents and skills in `~/.claude`, so `raf` copies them there,
substituting paths and the interpreter in place of `C:/Users/...`.

Hooks that read the session transcript (`compact_history.py`, the reflection hook, the chief-assistant hook, the subagent-tasks guard) do not
trust the `transcript_path` of their input: Claude Code names it after the session's current cwd, but a session resumed
in another cwd keeps its file where it began. `base/hooks/transcript_file.py` resolves it: the named path when it is a
file, else the existing `<config dir>/projects/*/<session_id>.jsonl` (the newest when several; the config dir is
`CLAUDE_CONFIG_DIR` or `~/.claude`), else the named path. The guard also looks for the subagent transcript under the
resolved main transcript's folder. Hooks outside `base/hooks` put the clone's `base/hooks` on `sys.path`.

## Session record

`base/hooks/session_record.py` keeps one JSON file per Claude Code session in `~/.raf/sessions/<session_id>.json`.
The `SessionStart` hook runs it with `start`, the `SessionEnd` hook with `end`; both receive the hook's JSON on stdin.
It is Python 3 with the standard library only, run as `python -I`.

Record fields: `session_id`, `cwd`, `transcript_path` (kept as Claude Code named it, after the cwd; rig's readers resolve it to the existing `<config_dir or ~/.claude>/projects/*/<id>.jsonl`, see rig-sessions-design.md), `config_dir` (the `CLAUDE_CONFIG_DIR` value, empty for the default
login), `pid_error` (null, or why the pid is unknown), `started_at` (UTC, whole seconds). The record holds no process
fields: one session id can have several Claude Code processes at once (a window and a `claude -p --resume` of the same
id), so each process has its own file `~/.raf/sessions/<session_id>/processes/<pid>.json` with `pid`,
`pid_created` (the process creation time in UTC with microseconds, so a reused pid is recognised), `started_at`,
`source` (`startup`, `resume`, `clear`, `compact`) and `config_dir`. A session is live while any process file names a
running process with that creation time.

Write rules:
- `start` writes its own process file and the record. A later `start` of the same session (resume or compact) keeps
  `started_at` of the record. It also deletes process files whose process is gone, and migrates a legacy record
  (one with `pid`, `pid_created` and no `ended_at`) whose process is still live into a process file, removing those
  fields from the record.
- `end` deletes only its own process file (found by its pid); other processes of the session are untouched. Without
  a record or a process file it writes nothing. A legacy record is read as one process: `end` sets its `ended_at`.
- A session id outside `[A-Za-z0-9_-]{1,128}` and unreadable input are ignored before any lookup.
- The file is written atomically: a temp file in the same folder, then `os.replace`.
- The hook never breaks a session: it prints nothing and exits 0; errors go to stderr.

PID rule: the walk starts at the hook's parent process and goes up the process tree. `CLAUDE_PID` is used only if it names
a `claude.exe` (or `claude`) that is an ancestor of the hook; otherwise the nearest Claude ancestor is taken. Wrappers
(`cswap`, `cmd`, `bash`) are never chosen. The process table comes from PowerShell `Get-CimInstance Win32_Process` on
Windows (10 seconds, stdin closed) and from `/proc` on Linux. Elsewhere the record holds `pid` null and a `pid_error`.
Evidence: `docs/research/claude-pid-from-hook.md`.

Known limits: macOS is not covered; a Claude Code installed through npm (a `node` process) is not matched; the account
is not a field and is derived from `config_dir`.

## Base and features

The `feature.json` manifest sets: name, description, whether it is on at install, platforms, dependencies on other
features, rule pieces with a target (`shared` or `claude`), hooks, settings keys, plugins, agents, skills, hub commands,
programs that must be on the machine, and how to install them without root. The description is a plain English string;
the optional field `translations` holds the texts in the other languages,
`{ "ru": { "description": "..." } }`, and `raf` shows the one in the current language, or the English one when the
language has no translation (see "Language").

In the current format `rules` refers by the `path` field to a file relative to the part; the order of pieces is the order
of the array. `platform`, `whenEnabled` and `whenDisabled` restrict rules. `hooks` holds `event`, `matcher` and `command`;
`args`, `platform`, `timeout`, `statusMessage`, `translations`, `async`, `asyncRewake` and `shell` are optional;
`statusMessage` is a plain English string and the hook's `translations`, `{ "ru": { "statusMessage": "..." } }`, holds
its texts in the other languages (see "Language"). The substitutions
`{{CLONE}}`, `{{HUB}}`, `{{HOME}}`, `{{BASH}}` and `{{PYTHON}}` are resolved at apply time for rules, hooks, settings
values, agents, skills and copied files. `settings` sets a dotted key and a value; `id`, `kind` and `platform` are
optional. `kind` is `value`, `list-entry` or `install-default`; without `kind`, the permission lists `permissions.allow`,
`permissions.deny` and `autoMode.allow` are extended, other values are replaced. `assets` holds `sourcePath`/`targetPath`
pairs relative to the feature clone and to `~/.claude`; paths cannot leave these directories. `files` lists extra sources
that stay in the clone; `agents` and `skills` list the source files and directories to copy. Programs can be restricted by
`platform`. Plugins are given by the selector `plugin@marketplace`; the hub's local plugin is taken from the hub clone. A plugin shipped inside the rig clone is given as
`rig:<folder>` (a plain kebab-case name): it resolves to `plugins/<folder>` of the clone, a folder holding
`.claude-plugin/marketplace.json`. The marketplace name comes from that file and the plugin id is `<folder>@<marketplace name>`;
the file must list a plugin named `<folder>`. `base` lists `rig:agent-rig-window`, the in-window module, so every machine gets it.
`hubCommands` is a list of command names the feature declares for the hub.

The program a hook `command` names (`{{PYTHON}}`, `{{BASH}}`, `rtk`) is resolved once, in the rig process at apply time,
to an absolute path, and `raf check` uses the same resolution. A bare name would be looked up in the PATH of whatever
process starts the hook (Claude Code), where on Windows `bash` finds the WSL launcher in System32 and `python` the
WindowsApps stub. On Windows `bash` is the Git Bash derived from the installed Git (`git --exec-path`), never a fixed
path, and `python` must be a real interpreter, not a WindowsApps alias. A program that cannot be resolved fails
`raf apply` naming the program and the feature; `raf check` reports a recorded hook program that no longer exists and
asks for `raf apply`, which also replaces older bare-name entries. Only the hook `command` is absolute: `{{PYTHON}}` in
rules, agents and permission strings stays the bare name, because that is what agents type and what the permission
patterns must match.

If a needed program is missing at `enable` or update, `raf` installs it itself when root is not needed. It does not install
system packages: it prints the command, and at update `raf check` fails, the rollback runs and an event with that command
arrives.

The composition of the base and features. File paths are relative to the part's own directory (`<clone>/base/` or
`<clone>/features/<name>/`). Hook scripts, tools and the other `files` stay in the clone and run from there; only
`agents/`, `skills/` and `assets` are copied into `~/.claude`. Rule text therefore names helper files as
`{{CLONE}}/base/tools/patchlib.py` and uses `{{HOME}}/.claude/...` only for what `raf` installs there or for the Claude
Code locations (`CLAUDE.md`, `settings.json`, `skills/`, the directory itself); a test checks every such path.
Sections are headings in `CLAUDE.md` and `~/.codex/AGENTS.md`.

| Part | On at install | Platforms | Files | Hook | Rules |
|---|---|---|---|---|---|
| base | always | all | `hooks/project-tmp.sh`, `hooks/project-tmp-settings.ps1` (Windows only), `hooks/compact_history.py`, `hooks/no_ampersand.py`, `hooks/system-temp-guard.py`, `tools/patchlib.py`, `tools/account-allowlist.py`, `agents/explore.md`, `agents/general-purpose.md` | SessionStart and PreToolUse | see below |
| `reflection` | yes | all | `hooks/reflect.py`, `hooks/reflect_prompt.md` | `Stop` | — |
| `chief-assistant` | yes | all | `hooks/assist.py`, `hooks/assist_prompt.md` (depends on `reflection`: shares its transcript parsing, rules loading and model call; and on `subagent-tasks-guard`: shares its reading of which background tasks are alive) | `Stop` (asyncRewake) | — |
| `codex` | yes | all | `tools/codex-run.py`, `agents/codex.md`, plugin `codex@openai-codex` | `SessionStart`: `codex-run.py session-hint` | "Delegating to Codex" |
| `telegram` | yes | all | plugin `telegram-hub` from the hub clone, the hub service, including `/bash` | plugin hooks | "Attention chime", the line about Telegram mode |
| `rtk` | yes | all | the `rtk` program, `RTK.md` | `PreToolUse`: `rtk hook claude` | — |
| `superpowers` | yes | all | plugin `superpowers@claude-plugins-official` | — | — |
| `skills` | yes | all | `skills/measurement-runs`, `skills/mutation-check-new-tests`, `skills/spec-drafting` | — | — |
| `volunteers` | no | Windows | the `uvx` program, `tools/volunteer-run.py`, `volunteer-models.py`, `volunteer-launch.ps1`, `volunteer-design.md`, `volunteer-probes.md`, `agents/volunteer.md` | `SessionStart`: `volunteer-run.py session-hint` | "Delegating to volunteers" |
| `pwsh`, `cmd` | no | Windows | hub commands, depend on `telegram` | — | — |
| `js-ts-rules` | no | all | — | — | "JS/TS code conventions" |

`tools/tests/` go into the repository together with the scripts. The `volunteers` tests live in its feature.

The base PreToolUse hooks reject background Bash starts and explicit tool write targets in system temp. The temp guard
allows project `.tmp` and home-directory sessions; variable-based and computed shell paths are outside its literal check.

The repository has no personal paths or project names. The folders in which a volunteer works are listed in the local file
`~/.raf/volunteer-projects.json` (`{"allowed": ["<folder>"]}`). Without this file the volunteer refuses all folders.

Account allowlist. The local file `~/.raf/account-allowlist.json` (`{"codex": [1, 4], "volunteers": [1, 4]}`)
lists, per category, the claude-swap (cswap) account numbers that may use the `codex` and `volunteers` features. One
shared module, `base/tools/account-allowlist.py`, loaded by path by `codex-run.py` and `volunteer-run.py`, resolves the
session's account and answers whether a category is allowed:
- The account: no `~/.claude-swap-backup/sequence.json` means no cswap, the account is unknown and nothing is
  restricted. With `CLAUDE_CONFIG_DIR` unset or resolving to `~/.claude` the account is `activeAccountNumber` of
  `sequence.json`; with `CLAUDE_CONFIG_DIR` = `.../<N>-<name>` it is `N`; anything else is "cannot be determined".
- A missing file or a missing category key leaves that category unrestricted. With the category listed and cswap
  present, an account outside the list, or one that cannot be determined, is refused (fail closed). A malformed file
  refuses every category and names the file.
- Enforcement is in the launchers, before any work is spent: `codex-run.py` and `volunteer-run.py` refuse `start` and
  `reply` (a reply also spends the line's work); `list`, `cancel`, `wait`, `attach` and `prompt-path` stay allowed. The
  refusal names the category, the account number and the file.
- Each feature declares a `SessionStart` hook, `<launcher> session-hint`. It prints a context hint (do not launch the
  subagent of that feature; do the work as the rules describe with the feature off, silently) only when the current
  account is not allowed, so a session on another account never spends a delegation attempt. The hint is model context,
  not user output, so it is English like the other hook texts; only a hook's `statusMessage` is translated.
- The query for outside programs, the contract for readers outside the launchers (the telegram hub's `/info` uses it to hide
  the Codex and volunteer blocks on an account that is not allowed): `python -I <clone>/base/tools/account-allowlist.py check
  <codex|volunteers> --config-dir <dir>` prints one line of JSON, `{"allowed": true|false, "reason": "<empty or refusal
  text>"}`, and exits 0 in both cases. `--config-dir` plays the role of the session's `CLAUDE_CONFIG_DIR`; an empty or omitted
  value is the main login; the process's own `CLAUDE_CONFIG_DIR` is ignored. An unknown category or bad usage is an argparse
  error with a nonzero exit. The answer comes from the same `check` the launchers use, so no reader reimplements the rule.
  Importing the module runs no CLI.

Reflection judge per project. The `reflection` hook reviews each turn with Haiku, and Sonnet decides when Haiku finds a
problem or is unsure. A project can be judged by Codex instead. The local file `~/.raf/reflection-projects.json`
(`{"codex": ["<folder>", ...]}`) lists the folders; a session whose working directory is a listed folder or lies below one
is judged by Codex, every other session keeps the pair. To add a project, add its folder to the list (the next turn picks
it up; no `raf apply`). A missing file or a missing `codex` key means no project; a malformed file means no project too, and
the log line names it. Folders are compared after resolving links, with separators and, on Windows, letter case unified; a
sibling that only shares a name prefix is not inside.
- The review input is the pair's: rules, prior reflections, state, conversation, final message and the full-turn file, with
  the reviewer instructions of `reflect_prompt.md` and a short wrapper (`reflect_codex_prompt.md`) that makes the run read-only
  and asks for the verdict as one line `VERDICT_JSON: {...}` in the report. The answer has the pair's schema and kinds,
  except that the verdict is `ok` or `problem` (Codex is the final judge; `unsure` does not exist for it), so the wake
  text and the wake guard are shared.
- Codex runs only through the launcher `codex-run.py` (`start --json --factory --run-seconds N`, model `terra`, effort
  `medium`, read-only, cwd of the session; then `wait`, and `cleanup` of the job folder), so the launcher's account check and
  Codex usage budget apply. The answer is parsed strictly: exactly one verdict line, valid JSON, only the schema's fields,
  `ok` with no problems, `problem` with at least one, integer `kind`, non-empty texts.
- Anything else sends that turn to the pair, and nothing is lost: a malformed answer, a budget refusal or usage limit, a job
  that did not finish in its time, a missing launcher, a launcher call that failed, too little time left. The log line
  (`~/.claude/reflect/log.jsonl`) has `judge: "codex"` with the job and its seconds when Codex decided; otherwise the pair's
  usual `judge` and `codex_error` with the cause.
- Time. The hook's `DEADLINE` is 300 s inside a 330 s hook timeout. A Codex job gets at most `CODEX_RUN_SECONDS` = 90 s
  (the launcher itself ends the job at that limit; the hook cancels it if the wait does not return) and never more than
  `DEADLINE - CALL_TIMEOUT` minus the time already spent, so the pair's first call can still start. Measured on this machine
  (terra, medium, five replays of real turns): the job took 21 to 27 s, the whole hook 25 to 29 s.
- Cost. A Codex review spends the shared Codex usage; the launcher refuses a start at the weekly or daily cap (the turn then
  goes to the pair). Five replays moved the 1% reading of the weekly window by one point at most.

The `codex` supervisor owns each Codex process tree through the shared process-job helper `base/tools/process-job.py`. It
closes the job after every turn or stop, including normal completion; if cancellation times out, the client stops the
supervisor by PID so the job is cleaned up with it.

Base rules:

| Target | Sections |
|---|---|
| `shared` | "Addressing the user", "Temporary files", "Tests and runs", "Specs are living documents" |
| `claude` | "Compact instructions", "Global rules vs project memory", "Ask-driven development", "Every message gets an answer", "Writing to the user", "Fixing a sent answer", "BLOCKERS GO FIRST", "Review and engineering method", "Subagent models", "Delegation: keep the main context small", "Commits", "No heredocs", "Background tasks and monitors" |
| `claude`, Windows only | "Windows commands go through Bash" |
| Stay personal | the person's own sections and lines: they are not part of the base and stay in their main files |

The line saying that routine work is done by `volunteer` and similar lines in the delegation section depend on features: if
`codex` and `volunteers` are absent, the work goes to Claude subagents. The text is built so that it does not refer to
anything turned off. Rules that apply only to Windows, for example about the Codex sandbox and Bun, go into Windows-only
pieces.

`settings.json` keys, other than hooks and plugins:

| Part | Keys |
|---|---|
| base | `attribution` with empty `commit` and `pr` |
| base, Windows only | `env.CLAUDE_CODE_USE_POWERSHELL_TOOL` = `0` |
| `codex` | permission for `codex-run.py` in `permissions.allow`, the `Agent(codex:codex-rescue)` deny in `permissions.deny`, entries about the wrapper in `autoMode.allow` and `autoMode.environment` |
| Stay personal | model, effort, auto-compact, `autoMode` rules not related to features, theme, the other `env` and denies |

Ownership is counted per value: `raf` owns a line in a list and a key in `env`, not the whole of `permissions` or `env`.

Switching rules:
- `disable` only turns off: it removes hooks, rules, commands, the plugin. Programs, logins and data stay.
- A feature on an unsuitable platform does not turn on, `raf` explains why.
- A feature that an enabled one depends on cannot be turned off, and a feature cannot be turned on without its dependencies.
- Rules and settings change at once, windows pick them up at the next start. A changed hook script works from the next
  call, including in open windows.

## Assembly

The main rule: the main files belong to the person and their agent, the agent may change them, and the mechanism survives
any edit of them. Everything in these files not written by `raf` is the personal layer.

`raf apply` is the only write mechanism, and it is idempotent. Before writing a main file a copy `*.bak-<date>` is made if
the file changes. A second copy on the same day with different content gets a number: `settings.json.bak-<date>-2`, then
`-3` and so on (`src/backup-path.ts`); a copy with the same content is not duplicated.

`apply` works as a transaction (`src/apply.ts`, `src/apply-journal.ts`):
1. Everything is computed purely, with no disk writes.
2. A journal is written to `state.json`: the expected hash of each file and of `settings.json`, and the new ownership
   entries.
3. The disk writes happen.
4. The final state is saved without the journal, then the events with stable identifiers are sent.

The next run first processes a leftover journal: a file with the expected hash is considered written by `raf`, the
ownership entry is taken from the journal, otherwise the old entry stays. A killed `apply` does not make `raf` files
foreign and does not repeat events.

1. **`~/.codex/AGENTS.md`.** `raf` updates only the block between the lines `<!-- rig:begin -->` and `<!-- rig:end -->`.
   The shared rules of the base and of the enabled features go there. Text outside the block does not change. No block: it
   is created at the start of the file. Only one marker present: it is removed, the block is created at the start of the
   file, an event is sent.
2. **`~/.raf/generated/CLAUDE.md`.** Rebuilt entirely from the Claude rules.
3. **`~/.claude/CLAUDE.md`.** It must contain both import lines: `@../.codex/AGENTS.md` and
   `@../.raf/generated/CLAUDE.md`. The exact line anywhere in the file is checked. If it is missing, it is added at
   the start of the file. The rest of the text does not change. Claude reads the shared rules through `AGENTS.md`, so they
   do not go into the generated file and are not duplicated. The person's text comes after the imports and outweighs them.
4. **`~/.claude/settings.json`.** Merged by the ownership rules below.
5. **Agents, skills, plugins.** Installed for enabled parts, removed for disabled ones. Plugins are installed through
   `claude plugin`. An installed plugin is up to date only by the facts of its installed copy, never by its id: apply reads
   `plugin list --json` and, for a plugin whose `version` differs from the `folderVersion` of its source folder, runs
   `claude plugin update <id> --scope user` (probed on Claude Code 2.1.325: it copies the new version into the plugin cache
   without `marketplace update`); for a plugin whose `installPath` no longer exists it runs `plugin install <id> --scope user
   --yes` again (`update` does nothing then). Refreshed ids are listed in `pluginChanges.updated`; a failing step fails the
   apply. A remote plugin has no `folderVersion`: only the missing `installPath` triggers a refresh.

Ownership rules: `state.json` stores every `raf` entry with the written value or the file hash.

| Case | What `raf` does |
|---|---|
| No entry, and no matching one either | Adds it, remembers it |
| The same entry already exists, but not from `raf` | Accepts it as its own, creates no duplicate. This is how an existing setup is taken over. A text file that differs from the source only in line endings (CRLF against LF) is the same entry; a binary file is compared byte for byte |
| The value or file was changed | Keeps the changed one, sends an event once |
| The entry was deleted, the feature is on | Restores it. Turning off must be done through `/feature` |
| The feature was turned off, the entry was not changed | Deletes it |
| The feature was turned off, the entry was changed | Deletes it, the changed value stays in the copy `*.bak-<date>`, sends an event with its path |

A hook entry is recognized by the script name in the command or by the command `rtk hook claude`; a user hook with the
same script and different `args` does not count as its own. The identifier of a settings entry is built from the key and
the value of the list entry, not from its number in the manifest, so reordering the manifest deletes and restores nothing.
A user entry in the place of a `raf` entry is preserved in a copy with the event `setting-kept`.

The person's personal skills and hooks are not part of the repository and do not count as `raf` entries. `raf` sets the
Claude Code update channel only at install, if the key is absent, and does not own it afterwards.

## Commands

Commands that change something take one lock. If it is taken, the command waits until it is free. The lock is released
also when the process holding it crashes, otherwise the wait would be eternal (`src/lock.ts`). The lock file is created
exclusively, with the owner's PID, start time and unique token. To recover a stale token, contenders claim numbered files
`<lock>.recover-<token>.<generation>` exclusively, advancing past a generation only after its recoverer is dead by identity.
The winner checks the token again and atomically replaces the lock without deleting it; a holder cleans finished claims for older tokens, leaving in-flight temporary files alone.
Legacy locks without a token use their owner identity as a recovery token. A holder removes the lock only if its token still matches.
If an owner or recoverer's start time cannot be found out, it is considered live; four consecutive failed identity probes end a
waiting acquisition with an error after reporting the probe problem. A successful wait resets the failure count. Lock and recovery-file read errors other than disappearance, malformed recovery claims, and failed atomic replacements share a separate four-failure budget, with a poll interval between attempts; a vanished lock is retried immediately after yielding. Non-waiting acquisition reports such a failure immediately and reports busy at the first existing recovery claim. Waiting acquisition yields between dead recovery generations. When a command starts waiting for the lock, it immediately, before waiting, reports the progress event `lock-waiting` on standard error (see "API output"), at once, not at the end of the command. It is reported by `raf update` (without `--pending`), `raf apply`, `raf feature <name> enable|disable`, `raf language en|ru` and `raf install`. If the lock is free or a stale one is taken at once, there is no event. `raf update --pending` does not wait for the lock: if it is taken it exits at once and reports no waiting event. Exit code 0 is success, 1 is failure. The output contract is in "API output": rig is an API for the hub, and every command prints only JSON.

External commands (`git`, `claude plugin`, `systemctl`) go through the common process runner
(`src/commands/process-runner.ts`): after 15 minutes they are stopped together with the whole process tree and counted as
failed; `git` never asks for a login (`GIT_TERMINAL_PROMPT=0`). The `systemctl --user` calls set `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` themselves if they are absent (this happens under cron). The `is-active` exit code 0 means
"running", 3 means "stopped", any other is a query error, not a stopped service.

- `raf install [--dev [--hub <path>]]`: checks programs, writes the state, enables the default features, runs `apply`, on
  a server adds the cron job. `--dev` turns on developer mode: the clone path is the checkout the command runs from; the
  hub path stays as the state records it, `--hub` names another, and with neither the command stops (no guessed path).
  On a machine that still has `~/.agent-rig` it also migrates the data folder (`raf-migration-design.md`).
- `raf install --check [--dev [--hub <path>]]`: lists what the install would do and changes nothing; refuses with reasons
  when a step is unsafe. `raf install --rollback`: undoes the migration, refusing when `~/.raf` holds newer data.
- `raf apply`: rebuild everything from the current state.
- `raf feature`: the list of features and their state.
- `raf feature <name> enable|disable`: switch and apply. If at `raf feature telegram enable` the hub service did not start,
  the enabling is cancelled and the command fails with an error.
- `raf language [en|ru]`: show or set the language, see "Language".
- `raf update`: update both repositories, see below. Refuses in mode `dev`. The versions for the update message are read
  from the `package.json` of the rig commit and the `plugin/package.json` of the hub commit; they are not taken from the
  working copy.
- `raf status`: versions, features, the last update, the pending hub restart, errors, as one raw object. `releases` holds the
  version from the `package.json` of the rig commit and the `plugin/package.json` of the hub commit, `versions` the full
  commit hash; an unknown version is `null`. `errors` holds only the errors recorded after the last `update-ok`; older ones
  stay in `events.jsonl`.
- `raf check`: the generated files and imports are in place, `settings.json` parses, every recorded hook matches the
  expected one by event, command, `args` and `matcher`, hooks are run the way Claude Code runs them (a hook with `args`
  is executed directly; a hook without `args` is a command string run through its shell: `bash -c`, or `powershell`
  when the hook's `shell` says so; any other `shell` fails the check) with a test event (for tool events it carries
  `tool_name` and `tool_input`) with `CLAUDE_PROJECT_DIR` pointing at a temporary directory, the interpreter and the
  programs of the enabled features are present, the hub service is running if `telegram` is on. If the service answered
  "not running", the check asks it twice more, with a pause of one systemd restart (2 s) plus a 1 s margin: a hub that is
  just restarting is not taken for stopped. On Windows `bash` is taken from Git Bash (`C:/Program Files/Git/bin/bash.exe`),
  otherwise the check fails with a clear message.
- `raf info --session <id>`: raw JSON readings of limits and context for one session, see `rig-sessions-design.md`.
- `raf help`: `{"usage":[...]}`, the list of command forms.

## API output

`raf` is an API. The client (the telegram hub) owns formatting, language and display; `raf` returns raw data. JSON is the only
output of every command except the internal `update-step`. Text in rig's language remains only in the `message` of an
error, in event texts and in the generated agent rules.

- **Success.** Exactly one JSON object on one line on standard output, exit code 0. Times are ISO-8601 UTC strings,
  percents are raw numbers, there are no ages and no display names. A block that a session may not use is absent from the
  object, not `null`. A block that could not be read is `{"error":{"code","message"}}` inside the object, and the command
  still succeeds.
- **Failure.** Exactly one line `{"error":{"code","message"}}` on standard output, exit code 1. Codes shared by every
  command: `usage` (arguments the parser refuses), `runtime-unavailable` (no home directory or no runtime),
  `internal-error` (an exception that escaped), `command-failed` (a failure without a code of its own). A command adds its own codes (`raf info`: `bad-session`, `unknown-session`,
  `state-unreadable`). The `message` is for people in the logs; a client branches on `code`.
- **Progress.** A command that runs long may report steps. Progress goes to standard error as JSON Lines, one
  `{"progress":{"code","data"?}}` per line, rendered by `renderProgress` in `src/output.ts`; standard output carries only
  the final object, so a client that reads it as one JSON value never sees a progress line. A command that has nothing to
  report prints nothing on standard error (`raf info` reports no progress).
- **`--json`** is a transitional note: `raf feature`, `raf status` and `raf language` still accept it and ignore it, so a
  client written for the old output keeps working; it goes away with the hub's move to the new contract.
- **Internal protocol.** `raf update-step` is run as a child by `raf update`, which reads its standard output and exit
  code as text (`runUpdateStepProcess`). It is not part of the API, keeps text failures and is exempt from the contract.
- **Guard.** `tests/api-output.test.ts` enumerates the commands from the dispatcher (`commandNames` in `src/cli.ts`):
  a command without a fixture fails it. Every command but the internal one must print the JSON error object for a
  failure and for malformed arguments and one JSON object on success. `PENDING_COMMANDS` is empty and stays as the place
  for a command added before it follows the contract.

| Command | Success output now | What the hub parses today | Status |
| --- | --- | --- | --- |
| `raf help` | `{"usage":[...]}` | nothing | JSON |
| `raf info --session <id>` | `InfoData` object (`src/info-data.ts`) | nothing yet | JSON |
| `raf session list` | `{sessions: [{id, cwd, transcriptPath, pid, startedAt, live, module}]}` | nothing yet | JSON |
| `raf exec start <shell> --cwd <dir>` | `{id, shell, cwd, pid, startedAt}`; command on stdin | nothing yet | JSON |
| `raf exec start rig -- <arg…>` | `{id, shell: "rig", pid, startedAt}`; rig's own command as a detached run | nothing yet | JSON |
| `raf exec status <id> [--from <offset> [--wait <ms>]]` | `{id, shell, cwd, state, startedAt, end?, result?, log}`; a rig run has `args` instead of `cwd` | nothing yet | JSON |
| `raf exec stop <id>` | `{id, stopping: true}` or `{id, state: "ended"}` | nothing yet | JSON |
| `raf exec list` | `{runs: [...]}` | nothing yet | JSON |
| `raf session compact <id> [--instructions <text>]` | `{session, tokensBefore, tokensAfter}` or `{session, skip}`; failure codes `usage` and common session errors; progress `session-waiting`, `session-running` | compact result | JSON |
| `raf session rename <id> <name...>` | `{session, name}`; failure codes `usage` and common session errors; progress `session-waiting`, `session-running` | rename result | JSON |
| `raf session autocompact <id> <N\|auto>` | `{session, window: N \| "auto", text?}`; failure codes `usage` and common session errors; progress `session-waiting`, `session-running` | autocompact result | JSON |
| `raf session stop <id>` | `{session, stopped, compacted}` or `{session, stopped: false, reason}` | session waiting | JSON |
| `raf session cleanup <id>` | `{session, compacted, backup, skillsRemoved}` | session waiting | JSON |
| `raf session run <id> [--mode <mode>] [--account <n>]` | `{session, pid, mode, account}`; failures `usage`, common session errors, `state-unreadable`, `launch-unavailable`, `launch-invalid`, `launch-account-lookup`, `launch-failed`, `launch-timeout`, `session-running`; no progress | nothing yet | JSON |
| `raf session start <id> --cwd <absolute dir> [--account <n>] [--mode <mode>]` | `{session, pid, mode, account}` (`terminal: true` under the relay), as `run`; failures `usage`, `session-bad-id`, `session-running`, `session-exists`, `session-ending`, `launch-invalid`, and `run`'s launch failures; no progress | nothing yet | JSON |
| `raf session mode <id> <mode>` | `{session, mode, pid}` or `{session, mode, changed: false}`; run and stop failures; progress `session-waiting`, `session-running` | nothing yet | JSON |
| `raf status` | the `StatusView` object (`schemaVersion: 1`, `mode`, `versions`, `releases`, `features`, `lastUpdate`, `pendingHubRestart`, `errors`; times as recorded in `events.jsonl`); failures `state-unreadable`, `features-unreadable` | `status --json`, strict schema (unchanged fields) | JSON |
| `raf feature` | `{"features":[{"name","description","enabled","platformAllowed"}]}` (`description` in rig's language); failure code `feature-failed` | `feature --json`, strict schema (expects a bare array, must unwrap `features`) | JSON |
| `raf language [en\|ru]` | `{"language"}`; setting: `{"language","changed"}`; failure codes `not-installed`, `language-failed`; progress `lock-waiting` | `language --json`, strict schema (unchanged); `language <x>` as text for Telegram | JSON |
| `raf feature <name> enable\|disable` | `{"feature","enabled"}`; failure codes `base-cannot-toggle`, `unknown-feature`, `feature-change-refused`, `service-not-started`, `feature-failed`; progress `lock-waiting`, `program-install` (`data: {name, command}`), `service-stopping` | text, shown to the user in Telegram | JSON |
| `raf update [--pending]` | `{"mode":"update"\|"pending","outcome":"complete"\|"checked"\|"deferred"}` (`complete`: a full update ran to its end, what changed is in `events.jsonl`; `checked`: the pending check ran, and it is now printed too, one line per cron run; `deferred`: the check found the lock taken); failure code `update-failed`; progress `lock-waiting` and `update-step-output` (`data: {step, line}`, one text line of the child `update-step`) | text, shown to the user in Telegram | JSON |
| `raf install [--dev [--hub <path>]]` | `{"mode","paths":{"repo","hub"},"enabledFeatures":[...],"missingPrograms":[{"name","command"}],"changedFiles":[...],"pluginChanges":{"installed","updated","uninstalled","marketplacesAdded","marketplacesRemoved"},"cron","dataHome":{"moved","bridge","backup","carriedFiles","pendingReason"}}` (`cron` is `skipped` on dev, else `unchanged` or `updated`; `bridge` is `none`, `already`, `bridged` or `pending`); failure code `install-failed`; progress `lock-waiting`, `data-moved`, `data-bridged`, `data-bridge-pending` | nothing | JSON |
| `raf install --check [--dev [--hub <path>]]` | `{"mode","paths":{"repo","hub"},"hubFrom":"state\|option\|server","layout","steps":[{"action","from","to","paths"}]}`; failure code `install-check-refused` (the message lists every reason) | nothing | JSON |
| `raf install --rollback` | `{"restoredFiles","unlinked","backup","message"}`; failure code `install-rollback-failed` (also when `~/.raf` holds data newer than the migration) | nothing | JSON |
| `raf apply` | `{"changedFiles":[...],"pluginChanges":{"installed","updated","uninstalled","marketplacesAdded","marketplacesRemoved"}}` (all lists empty: nothing changed); failure code `apply-failed`; progress `lock-waiting` | nothing | JSON |
| `raf check` | `{"checked":true}`; a defect is a failure `check-failed` (every problem in `message`, one per line), `check-environment` (only the environment could not be asked), `check-unreadable` (state or features unreadable) | nothing | JSON |
| `raf update-step` | text | parsed as text by the parent `raf update` | internal |

## Language

One shared setting, owned by `raf`: `language` in `~/.raf/state.json`, the value `"en"` or `"ru"`; a missing field
means `"en"`. `raf` and the hub are English by default and switch to Russian together, only after the human asks.

- `raf language` prints `{"language":"en"}`; `raf language en|ru` sets it under the rig lock, prints
  `{"language","changed"}` and emits the event `language-changed` whose text is in the new language. Setting the value that
  is already set is a no-op, with no event. Without `state.json` rig is not installed: `raf language` and
  `raf language en|ru` fail with a message to run `raf install` first. A `language` value that is not `en` or `ru` does not
  make `state.json` invalid: it is read as English everywhere, and `raf language en|ru` replaces it with a valid value
  (a repair, without an event).
- Every string that `raf` words for a human (error messages, progress, event texts)
  comes from one message catalog with the languages `en` and `ru`; the catalog is typed so that `ru` carries every key of
  `en`, and there is no Russian text in the code outside the `ru` catalog. An event text is written in the language that is
  current when the event is emitted. There is no exception for low-level failures (an unreadable `state.json`, a failed
  file operation, a failed process read, a Windows broker error): they live in the catalogue's `failure` group, the
  catalogue is passed down explicitly (a `messages` parameter or dependency field; the Windows broker request carries
  `language`), and the operating system's own text goes in as a parameter of the catalogue message. A guard test
  (`tests/message-catalogue-guard.test.ts`) fails on any English literal that reaches `err`/`fail`/`apiFail`, an
  `error`/`message`/`reason` field or a catalogue call from outside the two catalogue files.
  Each fact is said once: a port's message names the operation and the path and is the complete sentence; a caller
  passes it on unchanged or adds only context the port does not know (feature, step), never the same operation or path
  again (`tests/message-context-once.test.ts`).
- A feature description in `feature.json` is a plain English string; the other languages go into the optional
  `translations` field, keyed by language: `{ "ru": { "description": "..." } }`. `raf feature`
  prints the description in the current language, falling back to the English string, and always as a plain string, so the
  contract field stays a string.
- A hook's `statusMessage` follows the same pattern: the plain string stays English (the previous release reads new
  manifests during `raf update` and ignores unknown keys), the hook's `translations` holds `{ "ru": { "statusMessage":
  "..." } }`. `settings.json` carries the message in the language in force at apply time, English when the hook has no
  translation for it. `raf language en|ru` that changes the language reruns the normal apply (the same `applyRig`, under
  the same rig lock) with the new language, so rig's own hook entries are rewritten; a hook entry the user changed by
  hand follows the usual ownership rules and is kept.
- `raf status` has no language field, because the hub validates this object with a strict schema. The hub learns the
  language from `raf language`.
- Agent replies (Claude, Codex) are not tied to the setting: the rules tell agents to reply in the user's language. The rule
  about addressing the user informally applies to any language with a formal and an informal "you".
- The rule texts, the tool documentation and the repository documents are English.

## Update

Cron calls `raf update` on the server once an hour, the output goes to `update.log`. A second cron job every 5 minutes calls
`raf update --pending`: it performs only the check of the pending hub restart from step 7 and exits at once without one. On
success it prints the one-line object `{"mode":"pending","outcome":"checked"}` and exits.

1. Take the lock. Handle the pending hub restart, see step 7.
2. Fetch `main` of both repositories. Nothing new — exit.
3. If the pair of new commits equals the bad pair, exit. Exactly this pair is considered bad; each new commit on top of it is
   tried once, so a fix arrives by itself and no manual resolution is needed.
4. If at least one clone has local changes or local commits, or a clone is not on `main`, the update is skipped entirely,
   the clones are not touched, and one event with the reason is sent. This way a mix of new and old versions cannot appear.
   The same failure reason gives one message; a new one arrives only when the reason changes or after the problem is gone.
   If the failure disappeared without new commits, one `update-ok` event reports it. Remember the current commits and move
   only by fast-forward.
5. `apply` and `check` of the new code run in a child process
   `bun <clone>/src/cli.ts update-step apply|check <pid> <start time>` under the parent's lock: this way a broken `cli.ts`
   of the new commit does not pass the check by the old code. The service command accepts only the PID and start time of the
   parent that holds the lock.
6. Failure: return both repositories to the remembered commits, `raf apply` again, record the pair as bad, send an event.
   The rollback is done by the parent, that is, the old code; the previous `settings.json` and rules are restored by its
   repeated `apply`. A rollback to a release before 0.3 drops the `language` setting from `state.json` (the old parser does
   not know the field), so the language falls back to English. A child process that crashed or failed to start also ends in a rollback. A `check` that could not poll
   the environment (for example, a service bus failure) also rolls back, but does not record the pair as bad. `badPairs`
   stores only the last bad pair. The update event is delivered exactly once, even through a failure: it is first written to
   the state as `pendingEvent`, sent, then cleared.
7. Success: rules and hooks already work. If the hub changed, a pending restart is remembered and the event
   `hub-restart-pending` is sent. The hub waits until no session has a turn in progress, writes
   `~/.raf/hub-restarting.json` and exits; systemd starts it with the new code, and it writes
   `~/.raf/hub-ready.json` with the commit. There is no separate restart message: one `update-ok` event with the
   versions describes the update. `raf update --pending` looks at these files: 5 minutes after `hub-restarting` there is no
   readiness of the new commit — rollback as in step 6. The limit is 5 minutes and the check runs from cron every 5 minutes,
   so the rollback happens 5-10 minutes after the hub restart. The hub waits for idleness without limit and does not
   interrupt the agents' work; after a day of waiting one event arrives. New commits that arrived during the wait are
   applied as usual. The pending restart stores the last pair on which the hub confirmed startup: the rollback returns it,
   and the last tried pair is recorded as bad. If `telegram` is off, no restart is awaited. On Windows the restart of the
   hub's Scheduled Task runs as a detached start outside the caller's job (the mechanism of rig-exec-design.md), with a
   30 second grace: a failure inside the grace is reported, a restart still running after it counts as started. Without
   this, stopping the task would end its job and kill `raf update` and the restart itself.
8. A feature appeared that is not in `state.json`: it is recorded as off and an event with the enable command is sent.

The parent process of an update is the previous release, and it reads the manifests of the new commit. So the formats of
`feature.json` and `state.json` must stay readable by the parser of the previous release: a field it requires keeps its
type, and new data goes into new optional fields that the old parser ignores.

Claude Code on the server is on the `stable` channel: it lags by about 8 days. In development mode it is on `latest`, so a
breakage of the internal mechanisms the hub relies on is most likely seen there earlier.

Auto-update applies everything that landed in `main`. The protection: a GitHub account with two-factor authentication and
`raf check` with rollback.

## Hub connection

The hub and `raf` are different applications. The hub requires `raf` and does not duplicate its logic. The contract below
is common to both: `raf` and the hub can be built by different agents.

**The `telegram-hub` plugin.** Claude Code reads the plugin straight from the hub clone (in `plugin list --json` it has
`readFromFolder`; verified on Claude Code 2.1.314, `plugin update` at an unchanged version answers "nothing to update. Edits there take effect at
the next session start or /reload-plugins"). A new hub commit reaches new Claude sessions without a command; an already
open window holds the loaded code until it restarts or runs `/reload-plugins`. Rollback works the same way. The hub version
is stored in `plugin/package.json` and read from the commit under check; the raf version is stored in the root
`package.json` and is also read from the commit. `raf` takes the hub marketplace name from
`<hub>/.claude-plugin/marketplace.json` and does not hard-code it: the hub may rename it, and `raf` brings the state to the
new name by removing the old identifier and installing the new one.

**Commands.** The hub itself accepts `/feature`, `/feature <name> enable|disable`, `/rig status|update` and
`/rig language en|ru` from users in `allowFrom`, calls `raf` and shows the output. The messages do not pass through an
agent. If `raf` is not found, the hub answers that it is missing. The hub reads the final JSON object from standard output and
the progress events from standard error (see "API output"), and words the reply itself.

**Feature state.** The hub learns it with the command `raf feature` at start and on the event `features-changed`.
`raf` does not touch the hub configuration. The commands `/pwsh` and `/cmd`, when the feature is off, answer how to turn it
on.

**Language.** The hub reads the language with `raf language` at start and on the event `language-changed`, and shows
its own messages (replies, buttons, prompts) in that language. `/rig language en|ru` from a user in `allowFrom` calls `raf`
and shows its output, like `/rig status|update`. The hub does not store the language itself; the single owner is `raf`
(see "Language").

**JSON contract.** `raf feature` prints `{"features":[...]}`; each feature has exactly the fields `name`, `description`,
`enabled` and `platformAllowed`. `description` is a plain string in the current language. `enabled` is the saved state flag,
`platformAllowed` shows availability on the current OS. `raf status` prints an object of version `schemaVersion: 1`
with the fields `mode`, `versions`, `releases`, `features`, `lastUpdate`, `pendingHubRestart` and `errors`. `versions`
contains `raf` and `hub` (a commit string or `null`); `features` uses the same array format as `raf feature`;
`releases` contains `raf` and `hub` (a version string from the corresponding commit or `null`). The raf version is taken
from the root `package.json`, the hub version from `plugin/package.json` in the hub clone. `lastUpdate` is the last update
event or `null`; `pendingHubRestart` is the saved state value or `null`; `errors` is an array of objects
`{type, time, text}`. The order of feature elements is set by the manifest name, and the order of object keys is fixed by
the CLI. The hub parses these fields. `raf language` prints the object
`{"language":"en"}` with `"en"` or `"ru"`.

**Events.** `raf` appends lines to `~/.raf/events.jsonl` in one write operation. One line is one JSON:
`{"id":"...","time":"ISO 8601","level":"info|warn|error","type":"...","text":"text for the human"}`.
Types: `update-ok`, `update-skipped`, `update-failed`, `rollback`, `feature-new`, `features-changed`, `language-changed`,
`setting-kept`, `block-restored`, `hub-restart-pending`, `hub-restart-waiting`. The hub reads the file from the place
recorded in `~/.raf/events.offset`, sends `text` to the common topic, with a sound by `level`, and updates the offset.
It handles the service types `features-changed`, `language-changed` and `hub-restart-pending` itself. While the hub is off,
events wait in the file. Only `raf` may shrink the file: it clears it entirely when the file has grown and been read to the
end. No lock with the hub is needed for this: an offset past the end of the file is treated by the hub as shrinking, and it
reads from the start.

**Service.** On Linux it is the systemd user service `telegram-hub.service`, on Windows the Task Scheduler task
`telegram-hub`. It is installed by the hub script; `raf` only starts, stops and checks it.
`~/.raf/hub-restarting.json`: `{"time":"ISO 8601"}`. `~/.raf/hub-ready.json`:
`{"commit":"<full hash>","time":"ISO 8601"}`.

**Turning Telegram off.** `/feature telegram disable` is allowed, with confirmation by a button. The hub sends the command
to turn it back on (`raf feature telegram enable` on the server) and runs `raf`. The hub service is stopped by the last
step, so `raf` must live to the end even when its parent, the hub, exits. Otherwise the turn-off would break off in the
middle.

## Server install

The human: logs into the server as a non-root user, installs Claude Code on the `stable` channel, signs in to the account
and tells the agent "Deploy this here" with a link to the repository. Then follows the one list from the agent: the bot, the
supergroup with topics, the token, the Codex login, a message in the group. The human enters tokens and logins themselves;
they do not reach the agent's chat.

The agent, following `INSTALL.md`: prepares the system with the script `scripts/prepare-server.sh` (packages, `cron`,
linger, the channel permission; if `sudo` asks for a password, the human runs the script), clones both repositories into
`~/.raf`, runs `raf install`, prepares the hub config and gives the human one list; it stops before that only if
`sudo` asks for a password or the channel permission file is already taken. The hub does not start without a token, so the
agent starts the service after the list. The group ID and the human's ID it takes from the hub log, by a random group name
from the list: a stranger with the bot in their own group does not know it. At the end it checks `raf status` and reports:
done, or what the human still has to do, with exact commands.

The install agent talks to the human in the human's language. `raf` itself stays English after install; the final list
tells how to change the language: `raf language en|ru` in the terminal or `/rig language en|ru` in Telegram.

tmux is a program that keeps the terminal on the server after an SSH disconnect. The hub starts sessions from a topic in it.

## Development mode

Mode `dev` is for the one who develops `raf` itself on Windows with Git Bash: the working copy is also the live install.
Hooks run from it, so switching a branch changes the live setup at once: this is a deliberate decision. The update here is
an ordinary `git pull` and `raf apply`, there is no auto-update, and the hub is restarted by the hub script
`scripts/restart-hub.ps1`.

`raf install --dev` turns on mode `dev`: the clone path is the current checkout, the hub path is the one the state
records (or `--hub`); if desired, `volunteers`, `pwsh`, `cmd` are enabled in it.

If rules and hooks are already written by hand, they are moved to `raf` entries like this:
1. A copy of `~/.claude` and `~/.codex`.
2. The text that `raf` now brings is removed from the main files, by the tables above. The personal stays.
3. `raf install --dev`; entries matching `raf` are accepted as its own by the ownership rules.
4. A before-and-after comparison: the set of rule sections and the normalized `settings.json`. All differences are printed
   as a list, and the human confirms them.

## Publication

Both repositories are public, license MIT.

## Checks

Done when everything passed:
1. Docker, clean Ubuntu 24.04: `raf install` from scratch, `raf check` green.
2. Turning each feature on and off: rules, hooks and settings change, a repeated `apply` changes nothing.
3. Foreign `settings.json` keys, the `CLAUDE.md` text and the `AGENTS.md` text outside the block do not change at either
   `apply` or update. A deleted import line returns, a changed value stays, broken markers are repaired without losing text.
4. Update: a new commit is applied; a broken one is rolled back and no longer applied; a fix on top of it is applied.
5. A new feature arrives off, enabled ones stay enabled.
6. The hub did not come up after a restart: both repositories roll back.
7. Two commands at once: the second waits for the end of the first, files are not corrupted. A killed process leaves no lock.
8. Reflection and the Codex wrapper start on Linux with a fake `claude` and `codex`.
9. Real Claude in a container, a test bot: a topic, a reply, `/bash`, `/feature`, a session started from a topic, the update
   event.
10. A scan of the whole history of both repositories is clean.
11. After moving existing manual rules and hooks to `raf` entries, rules and settings match the previous ones, apart from the
    confirmed differences.
12. Default English: on a fresh state (no `language` field) `raf status`, `raf feature`, `raf language` and the event texts are
    English, and `raf language` prints `{"language":"en"}`.
13. Language switch: `raf language ru` changes the output, feature descriptions and the text of the new event to Russian and
    emits `language-changed`; `raf language ru` again emits nothing; `raf language en` returns everything to English; the hub
    follows the switch (at start and on the event) and accepts `/rig language en|ru` from `allowFrom` users only.
14. `raf status` and `raf feature` keep the contract (the same fields and key order in both languages; no language
    field in `raf status`; `description` is a string).
15. No Russian text in the code outside the `ru` catalog and the `translations` of the manifests.
16. Every `feature.json` in the repository has a string `description` (the previous release must be able to read it).

Item 9 requires the developer to create a test bot and sign in to Claude once in the container.

## Decisions

Decisions made: one repository, `raf` without a service, the hub depends on `raf`, the composition of the base and features,
volunteers off in the common repository, personal rules local, updates from `main`, once an hour, rollback on failure, new
features off, both repositories public, events in the common topic, features for the whole machine, `disable` only turns
off, in mode `dev` the working copy is the live install, English by default, Russian by one shared setting, MIT, `stable`
on the server, changes in one clone stop the update entirely, the rollback returns both repositories, a hub that did not
come up counts as a failure, the generated rules are attached through `@` and survive an edit of the main files,
`/feature telegram disable` from Telegram is allowed, personal skills, hooks and the status line are not part of `raf`, the
hub waits for idleness without limit, `raf` installs programs without root itself, a deleted entry returns, rule sections
not included in the base stay personal, the hub check every 5 minutes, each new commit is tried once, commands wait for the
end of an update, at `disable` a changed entry is removed with a copy kept, a minimal set of `settings.json` keys,
addressing the user informally in the shared base rules (in any language with a formal and an informal "you"), new commits are applied while the hub
waits for idleness, the hub is called telegram-hub everywhere, there is no short name, agent replies follow the user's
language and not the setting, the install agent talks to the human in the human's language, and `raf` stays English after
install.

Implementation: Bun/TS for `raf`; paths and the file format in `~/.raf`; events through a file; `/bash` is part of
`telegram`; a block with markers in `AGENTS.md`; the shared rules stay in `AGENTS.md` so that Claude does not read them
twice; 5 minutes for the hub to come up; copying agents and skills into `~/.claude`; a changed entry of an enabled feature
stays with the human; accepting matching entries; one message catalog with `en` and `ru` for everything `raf` shows the human.
