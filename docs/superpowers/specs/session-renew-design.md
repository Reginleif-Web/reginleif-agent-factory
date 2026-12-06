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
