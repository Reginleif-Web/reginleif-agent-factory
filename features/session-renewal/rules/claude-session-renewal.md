# Renewing the session at a stage boundary

Inside a stage keep compacting (`raf session compact`). At a stage boundary renew the session instead: a fresh session
in the same project and the same topic starts cheaper than a long compacted history carried into the next stage.

A stage boundary is when the stage is merged to main, no agent of your own is still running, and the plan and the specs
are up to date; the working tree is clean and the branch has nothing unpushed (the command refuses otherwise).

1. Write the handoff file in the project's temp folder (`$TEMP`), in your own words and in the user's language. Required
   sections, each with a non-empty body, under exactly these headings: `Goal and state`, `Next step`, `Open items`,
   `Where things are` (plans, specs, branches), `Owner's standing instructions`. Everything the next session needs and
   cannot read from the repository goes there; do not paste what the repository already holds.
2. Run `raf session renew --handoff <path>`. It checks the stage state and the handoff, starts the new session, and
   returns at once with its id. Finish your turn normally: the old session is stopped by the command's finisher once the
   new one is up and this one is idle.
3. If the command refuses, fix the reason it names (commit, push, complete the handoff) and run it again; do not work
   around a refusal.
