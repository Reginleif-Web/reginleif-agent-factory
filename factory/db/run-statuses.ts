// The one definition of "a run has ended" (temporal.md "Run rows"; database.md "Occupancy"). Every reader that asks whether a run is still live uses it:
// RecordRun (finished_at), the retention and rights readers, the load of the capacity limits, the release of a claim and its budget reservation, and the
// wake of the waiters. The triggers of migrations 0023, 0027 and 0030 name the same list in SQL (tests/run-end-definition.test.ts keeps them equal).
// `unclear` is not an end: the run ended and the worker cannot tell how, and a later inspection settles it (D16); until then it may still occupy its machine.

/** The statuses a run row can have (task_runs_status, migration 0004). */
export const RUN_STATUSES = ["created", "starting", "running", "finished", "failed", "died", "unclear", "cancelling", "cancelled"] as const;
/** The final statuses of a run: nothing runs any more, and migration 0021 revokes the run's registry tokens at one of them. */
export const ENDED_RUN_STATUSES = ["finished", "failed", "died", "cancelled"] as const;
/** Every status that is not an end: such a run counts against every limit until it is recorded as ended. */
export const OCCUPYING_RUN_STATUSES = RUN_STATUSES.filter((status) => !(ENDED_RUN_STATUSES as readonly string[]).includes(status));
