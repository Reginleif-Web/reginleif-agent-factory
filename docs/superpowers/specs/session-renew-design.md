# Session renewal at a stage boundary

`raf session renew` replaces the running Claude Code session with a fresh one in the same project and the same Telegram
topic, starting from a checked handoff. Compaction stays the tool inside a stage (at 400k, the owner's setting); renewal
happens only at a stage boundary, where a clean start is cheaper than carrying a long compacted history into the next
stage.

## When

The agent runs `raf session renew` itself, guided by a shared rule, when a stage is finished: merged to main, no agent of
its own still running, plan and specs up to date. Code enforces what it can check; the rest is the rule.

Checks in code (any failure refuses with the reason, nothing is launched):
- the command runs inside a raf session (its id from `CLAUDE_CODE_SESSION_ID`, as `raf session compact` does) that has a
  terminal relay;
- the working tree of the session's repository is clean, and the current branch has no commits that are not on its
  upstream;
- the handoff file exists, is recent (written in this session, after its start) and has every required section, each
  non-empty: `Goal and state`, `Next step`, `Open items`, `Where things are` (plans, specs, branches), `Owner's standing
  instructions`.
- no renewal of this session is already in progress.

## How

1. Rig picks a new session id (a UUID) and writes the handoff to `<dataRoot>/sessions/<new id>/handoff.md`.
2. Rig launches the new session through the same launch path as `raf session run` (terminal relay, account, channel
   flags, permission mode of the old session), with `--session-id <new id>` instead of `--resume`, in the old session's
   working directory, with a first prompt that tells it to read the handoff file and continue from `Next step`, and
   with `RAF_SUCCESSOR_OF=<old id>` in its environment.
3. The hub, when the new session's plugin enables with `RAF_SUCCESSOR_OF` set, moves the old session's topic to the
   new session (one store update: the new record takes the topic, the old record loses it) instead of creating a new
   topic, and posts one line in the topic that the session was renewed. It accepts the move only when the old session is
   known, has that topic, and the new session's working directory is the old one's; otherwise it creates a topic as
   usual and logs why.
4. A detached finisher started by the command waits until the new session is registered and its topic moved (bounded
   wait, a constant with its source), then waits for the old session to be idle at its prompt (the relay's idle signal,
   as for `/compact`), and stops the old session the way `raf session stop` does, which marks it owner-ended so a reboot
   never restores it. If the new session does not come up within the bound, the finisher stops it instead, leaves the
   old session running and posts the failure in the topic.

The command itself returns at once with the new session id; the old session finishes its turn normally.

## Mechanics in Rig

Off by default; enabled by `raf feature session-renewal enable`. The Rig feature `session-renewal` (`enabledByDefault:
false`) carries the rule chunk (`features/session-renewal/rules/claude-session-renewal.md`), so the rule reaches the
generated CLAUDE.md only while the feature is on, and `raf session renew` refuses with `renew-disabled` until then.

- `raf session renew --handoff <path>` answers `{old, new, handoff, finisherPid}`. The checks above refuse with the codes
  `renew-not-in-session`, `renew-no-relay`, `renew-in-progress`, `renew-dirty-tree`, `renew-no-upstream`, `renew-unpushed`,
  `renew-git-failed`, `renew-handoff-missing`, `renew-handoff-stale` (not modified after the session's current claude
  process started, which the relay record dates), `renew-handoff-incomplete` (headings are exact, any level, curly
  apostrophe accepted; a section's body runs to the next heading of the same or a higher level), and
  `renew-no-relay-launch` (only a relay launch carries the environment variable to claude: the relay's launch payload has
  an `env` object that raf-hub's terminal merges into the child's environment). The git checks run in the old session's
  recorded launch directory, the one the new session starts in.
- The new session's Rig record (`sessions/<new>.json`, with the old session's `config_dir`, so its account follows) exists
  before its first process; the SessionStart hook keeps it. `sessions/<old>/renew.json` holds the renewal's state
  (`starting`, `waiting-registration`, `waiting-idle`, `done`, `failed`); a marker still in progress after the finisher's own
  bounds added up counts as stale and blocks nothing.
- The finisher is the hidden session subcommand `raf session renew-finish <old> <new>`, started detached and hidden before
  the launch (a failed launch stops it). "Registered" is what `raf session run` counts as running: a live hook-recorded
  process or the relay's live claude child. Rig cannot see the hub's topic, so the topic move is not waited for.
- Bounds: registration `LAUNCH_REGISTRATION_WAIT_MS` (90 s, as for `raf session run`); the old session's idle prompt
  `COMPACT_TIMEOUT_MS` (10 min, as a queued `/compact`), holding for 600 ms (the relay's own settle before it types);
  the idle test is the relay's `/screen` read with the same prompt logic as raf-hub's `promptState`
  (`src/terminal-screen.ts`). The stop skips the compaction a plain `raf session stop` of a large session would start first.
- An old session that is not idle within its bound is left running next to the new one (stopping a working agent loses
  work) and the failure is recorded in `renew.json` and as a `session-renew-failed` event in `events.jsonl`; so is a new
  session that never registers (it is stopped, the old one stays). A success is a `session-renewed` event.

## Not in scope

Deciding automatically that a stage is finished (the agent decides by the rule); renewing sessions without a terminal
relay; Codex sessions.

## Readiness checks

- Refusals: outside a session, dirty tree, unpushed commits, missing or incomplete or stale handoff, renewal in progress.
- A renewal launches with `--session-id`, the handoff prompt, the old account, mode and channel flags, and the
  successor variable.
- The hub moves the topic only for a valid successor; a successor with a wrong directory or unknown predecessor gets a
  new topic.
- The finisher stops the old session only after the new one registered, marks it owner-ended, and rolls back (stops the
  new one, keeps the old) when the new one does not come up.
- Restore after a reboot brings back the new session, not the old one.
