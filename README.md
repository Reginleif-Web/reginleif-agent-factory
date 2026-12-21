# agent-rig

`raf` assembles a working environment for Claude Code and Codex: shared rules, hooks, plugins and programs. The environment is built from features: each one can be turned on or off with one command.

The repository is for anyone who works with Claude Code and Codex on several machines and wants their settings to match and to update themselves. Your personal rules stay yours.

The command is `raf` (`rig` still works as a compatibility alias: the same program). Rig is the factory: they are installed together, and the server parts (PostgreSQL, Temporal, the factory server) are optional; a Rig without them is the same Rig, just without a server.

`raf` does not keep a background process. It is a command on Bun and TypeScript with no runtime dependencies (`package.json` has only dev packages: type checking and one test guard (`typescript-api`, TypeScript 5 under another name)). All paths and settings live in `~/.raf/`.

`raf session list` lists recorded Claude Code sessions with their liveness and module availability.
`raf session compact <id> [--instructions <text>]` compacts a live session and returns raw token counts or a hook skip.
`raf session renew --handoff <path>` (from inside a session that runs under a terminal relay, at a stage boundary) starts a fresh session in the same project from a checked handoff file and, once it is up and the old one is idle, stops the old one; it returns at once. Off by default: enable it with `raf feature session-renewal enable`.
`raf session rename <id> <name...>` renames a live session and returns the name reported by its window.
`raf session stop <id>` compacts a large context if needed and stops the session.
`raf session cleanup <id>` compacts, stops, and clears remembered skills from the transcript.
`raf session autocompact <id> <N|auto>` sets the session's auto-compact window, as `/autocompact` does in its terminal.
`raf session run <id> [--mode <mode>] [--account <n>]` resumes a stopped session in a new terminal using a command built by rig for the platform: Windows Terminal (`wt.exe`, with `cswap` if found) on Windows, Terminal.app on macOS, `x-terminal-emulator` on Linux when `DISPLAY` or `WAYLAND_DISPLAY` is set, otherwise a detached `tmux` (install it on a server). With none of these the error is `launch-unavailable`. There is no launch template to configure.
When the configured hub has the optional `terminal` component installed (`npm ci --prefix terminal` in raf-hub), Telegram-enabled sessions instead run under its independent Node.js PTY supervisor. Startup dialogs and other terminal input can then be handled from the session's Telegram topic with `/terminal`. A launch may return `terminal: true` before Claude's plugin registers, so the owner has time to answer startup questions remotely. Existing live sessions keep their current terminal until stopped and resumed.
`raf session mode <id> <mode>` changes a session's permission mode, restarting it when needed.
`raf engineer [claude|codex] [--json]` shows or selects the chief engineer for both Telegram and the internal Factory role.
In Telegram use `/raf engineer`, `/raf engineer codex` or `/raf engineer claude` in an existing project topic.
The choice is global, survives restart, and retains each topic's own conversation history. A busy run is not interrupted by a switch.
Codex uses the owner's native CLI login; approvals arrive as Allow/Deny buttons. Its `/run` and `/stop` operate on Codex;
Claude-specific `/terminal`, `/compact`, `/mode`, `/cleanup` and `/info` are explicitly unavailable while Codex is selected.
The internal role needs the provider's machine configuration; see [operations](docs/agent-factory/operations.md).
`raf session restore [--dry-run] [--force]` reopens, once per boot, the sessions that a reboot cut short (a logon task runs it); a restored session whose work the reboot interrupted (read from its transcript) is launched with a first message, `claude --resume <id> "<prompt>"`, and continues by itself, the others wait at their prompt; `raf station lock-at-boot|install|uninstall|status|setup-autologon [--undo]|checklist [en|ru]` are the commands of the unattended Windows station (sign-in by itself, lock at boot, restore). Details: `docs/superpowers/specs/station-autostart-design.md`.
`raf exec start <shell> --cwd <dir>` starts the command read from stdin in a detached runner.
`raf exec start raf -- <raf arguments>` runs one of raf's own commands (the shell name `rig` is accepted too) (`update`, `feature`, `language`, ...) the same way, so the run outlives the caller; `exec`, `exec-runner` and `update-step` are refused.
`raf exec status <id> [--from <byte offset> [--wait <ms>]]` reads a bounded log chunk and the run's state; for a rig run that has ended it also returns `result`, the JSON object rig printed. With `--wait` the call returns as soon as the log has new bytes past the offset or the run has ended, and at the latest after `<ms>`.
`raf exec stop <id>` stops a run and its process tree.
`raf exec list` lists runs newest first.
Runs are stored in `~/.raf/exec`. On Windows a detached start leaves the job of the caller (for example the hub's Scheduled Task): first with `CREATE_BREAKAWAY_FROM_JOB`, and when the job forbids it, through a broker that `powershell` starts with WMI `Win32_Process.Create`. Nothing needs to be installed or configured for this.

Installing on a server is described in [INSTALL.md](INSTALL.md). Agent, you were asked to deploy this here: read `INSTALL.md` and follow its section "What the agent does".

## Features

A feature is a set of rules, hooks, plugins and programs under one name. The features `base` and `factory` are always on and cannot be turned off. The descriptions come from the manifests `base/feature.json` and `features/*/feature.json`. `base` also installs raf's own Claude Code plugin `agent-rig-window` from `plugins/agent-rig-window` of the clone (the in-window module).

| Feature | Default | Platforms | What it does |
| --- | --- | --- | --- |
| `base` | always on | Linux, Windows, macOS | Base rules and hooks. |
| `reflection` | on | Linux, Windows, macOS | Reflection after Claude Code turns. Projects listed in `~/.raf/reflection-projects.json` (`{"codex": ["<folder>"]}`; subfolders included) are reviewed by Codex through the Codex launcher instead of Haiku and Sonnet; when Codex cannot answer, the turn goes to the Haiku/Sonnet pair. |
| `chief-assistant` | on | Linux, Windows, macOS | Wakes the session when it stops with agreed plan work left: no question, blocker, poll or running background task explains the stop, and a plan it read or edited has open items. Needs `reflection` and `subagent-tasks-guard`. |
| `analysis-gate` | off | Linux, Windows, macOS | Requires a fresh `.tmp/analysis.md` (sections `## Unknowns` and `## Class`, valid 30 minutes) before agent launches and time estimates: Agent launches without it are blocked, and the reflection (if on) flags an estimate named without it. |
| `subagent-tasks-guard` | on | Linux, Windows, macOS | Blocks a subagent from reporting or ending while a background task it started (Monitor, background Bash, background Agent) is still alive: the refusal names the tasks and asks to stop them with TaskStop. The main session is never guarded. |
| `codex` | on | Linux, Windows, macOS | Delegating tasks through Codex. Which claude-swap accounts may use it is set in `~/.raf/account-allowlist.json`: `{"codex": [1, 4], "volunteers": [1, 4]}` (the `volunteers` key is shared with that feature). A missing file or key means no restriction; on another account the launcher refuses `start` and `reply` and the session gets a hint not to use Codex. |
| `telegram` | on | Linux, Windows, macOS | Integration with the Telegram hub. |
| `rtk` | on | Linux, Windows, macOS | Shortening tool output with RTK. |
| `superpowers` | on | Linux, Windows, macOS | The Superpowers plugin. |
| `skills` | on | Linux, Windows, macOS | Reusable Claude Code skills. |
| `js-ts-rules` | off | Linux, Windows, macOS | JavaScript and TypeScript conventions. |
| `video-look` | off | Linux, Windows, macOS | Lets agents watch videos: `video-look.py <file or url>` turns a video into contact sheets of stamped frames, a timestamped transcript (existing subtitles, otherwise faster-whisper on the GPU with a reported CPU fallback) and exact frames. Needs ffmpeg, uv and yt-dlp; run its `setup` once. Details: `features/video-look/tools/README.md`. |
| `volunteers` | off | Windows only | Delegating routine work to volunteer models. Allowed folders are listed in `~/.raf/volunteer-projects.json`: `{"allowed": ["<folder>"]}`. Which claude-swap accounts may use volunteers is set under the `volunteers` key of `~/.raf/account-allowlist.json` (`{"codex": [1, 4], "volunteers": [1, 4]}`); a missing file or key means no restriction. |
| `pwsh` | off | Windows only | PowerShell command in the Telegram hub (needs `telegram`). |
| `cmd` | off | Windows only | Command Prompt command in the Telegram hub (needs `telegram`). |
| `factory` | always on | Linux, Windows, macOS | Delivers the active Factory regulation to Claude sessions and keeps in-progress sessions current. There is no on/off switch: every install carries the factory hooks. They are silent when the factory is not configured (no server address or key): no output, exit 0, Claude Code's own permissions apply. A configured factory with an unreachable server: an ordinary session asks the owner; a factory-launched agent gets deny. |

Default values apply only at the first install. New features that appear in updates stay off until you turn them on.

## Commands

- `raf install [--dev [--hub <path>]]` installs rig: features, programs, plugins, the `raf` command. On a server also two crontab entries. With `--dev` it installs developer mode: the clone is the checkout you run it from, the hub path stays as `~/.raf/state.json` records it (`--hub` names another; with neither the command stops). On a machine that still has the old `~/.agent-rig` it also migrates the data folder to `~/.raf` without stopping running sessions: the old name becomes a link to `~/.raf`, the old folder is kept as `~/.agent-rig.pre-raf`.
- `raf install --check [--dev [--hub <path>]]` lists what the install would do and changes nothing; it refuses, with reasons, when a step is unsafe. `raf install --rollback` undoes the migration (refused when `~/.raf` already holds newer data). Details: `docs/superpowers/specs/raf-migration-design.md`.
- `raf apply` rebuilds the rules, hooks and settings from the enabled features.
- `raf feature` prints the list of features and their state as JSON.
- `raf feature <name> enable` and `raf feature <name> disable` turn a feature on and off. Turning off removes hooks, rules, settings, plugins, and also the agent and skill files copied into `~/.claude`; if you changed an entry, the changed value stays in a `*.bak-<date>` copy. Programs, logins and data stay.
- `raf update` fetches the fresh `main` of both repositories and applies it. `raf update --pending` checks whether the hub restarted after an update.
- `raf status` prints, as JSON, the mode, versions, the state of features, the last update and errors.
- `raf check` verifies that the install is intact and the hooks run.
- `raf language` shows the current language; `raf language en|ru` switches rig and the Telegram bot between English and Russian. English is the default.
- `raf info --session <id>` prints one JSON object with the raw readings for that session: Claude limits (the freshest reading among sessions of the same account), Codex and volunteer limits when those features are on and the account is allowed, and the context. The client formats it; errors are `{"error":{"code","message"}}` with exit code 1.
- `raf help` prints the list of commands as JSON.

## Updates and rollback

On a server cron runs `raf update` every hour. It fetches `main` of the `agent-rig` and hub repositories and applies them as one pair. If `raf check` fails after applying, `raf` returns both clones to the previous pair, remembers the failed one and writes an event to `~/.raf/events.jsonl`. It does not try that pair again.

If one of the clones has local changes or local commits, or a clone is not on `main`, the update is skipped, the clone is not touched, and one message with the reason arrives. If the hub did not confirm the restart within 5 minutes, `raf` rolls back: the check runs by cron every 5 minutes, so the rollback happens 5-10 minutes after the hub restart. `raf apply` and `raf check` of the new code run in a separate process: if it crashed or failed to start, `raf` rolls back too. External commands (`git`, `claude plugin`) are stopped after 15 minutes. In developer mode the update is unavailable.

Cron log: `~/.raf/update.log`.

## Personal rules

Write your own rules in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` as usual. Rig manages only its own pieces:

- in `~/.codex/AGENTS.md` it is the block between `<!-- rig:begin -->` and `<!-- rig:end -->`;
- in `~/.claude/CLAUDE.md` it is two import lines: `@../.codex/AGENTS.md` and `@../.raf/generated/CLAUDE.md`;
- in `~/.claude/settings.json` rig changes only the keys it wrote itself.

Everything else in these files rig does not touch and keeps on every apply and update.

## Development

1. Clone `agent-rig` and the hub (any folder; the install records its path).
2. In the `agent-rig` clone run `bun install`, then `bun run src/cli.ts install --dev --hub <path to the hub>` (the first time only: later runs keep the recorded hub path).
3. Check the install: `raf check`.

Raise the version in `package.json` in the same commit that changes what the user sees.

If the clone is in `.worktrees/`, the project root is the directory above `.worktrees/`. Tests run with `bun test`, types are checked by `bun run typecheck`. Tests in Docker are run by `scripts/test-docker.sh`. The live check of `raf session rename`, `compact` and `cleanup` against a real headless Claude Code session (it calls a model and costs a few cents) is skipped by `bun test` and runs only as `RIG_LIVE=1 bun test tests/live`.

## Scripts

- `scripts/prepare-server.sh` does the only install step that needs root: packages, `cron`, linger, the channel permission.
- `scripts/test-docker.sh` builds the Ubuntu 24.04 image `agent-rig-ubuntu-24.04-tests` and runs the scenarios from `tests/docker/` in it. One scenario runs by a prefix of its file name: `scripts/test-docker.sh 04`.
- `scripts/plugin-fingerprint.ts` records the content fingerprint of each plugin under `plugins/` (`.claude-plugin/content-hash`). Claude Code caches a plugin by its version, so `tests/plugin-version-guard.test.ts` fails when shipped content changed without a version bump; bump `version` in `plugin.json` by hand, then run `bun scripts/plugin-fingerprint.ts`.

## License

MIT. The text is in the file [LICENSE](LICENSE).
