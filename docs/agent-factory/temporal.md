# Agent Factory: Temporal design

Binding: [architecture.md](architecture.md) (D1-D34, the state table, state ownership); the registry and the regulation:
[governance.md](governance.md). Facts: [audit.md](audit.md).
Spec sections: "spec 5.2". Numbers are named settings; defaults are set in the measuring phase. "Call" marks a design
choice made here, open to veto. Table and column names are those of [database.md](database.md).

## Workflows

| Workflow | Queue | Id | Purpose |
|---|---|---|---|
| `TaskWorkflow` | `control` | `task-<task uuid>` | The only writer of task progress. One per task, child tasks included (they are ordinary tasks, not Temporal child workflows). |
| `MachineLivenessWorkflow` | `control` | `machine-liveness` | Started by a Temporal Schedule; reads last-seen times from the API, marks a silent machine OFFLINE, raises one notice per outage. |

| `PhysicalDevelopmentWorkflow` | `control` | `physical-dev-<program id>` | D34 (call: a separate workflow). The development programme of one platform or skill, beside `TaskWorkflow` with the same acceptance and audit: its life is months, so it is not one task. Stage, hypotheses, experiments, evidence, reviews and limits are rows in PostgreSQL ([database.md](database.md), Robotics tables); the workflow only sequences and waits. After a restart it resumes an unfinished experiment only after the real state of the robot is established, never from its history alone. Each physical task it makes is an ordinary task. Built when robotics starts; stages and gates in [robotics.md](robotics.md), Phases. |

No other workflow exists. A physical task is an ordinary task: a child task of a `TaskWorkflow` like any other (same
state table, same operation matrix), with dangerous operations and the physical BLOCKED kinds below; it has no workflow of
its own. The outbox relay is a loop in the Control Worker process, not a workflow. Priorities, queues of
tasks and concurrency limits (spec 17) are enforced in `SelectAgent` against PostgreSQL, not by a second scheduler: the decision and
the claim of the capacity it takes are one transaction under a lock (database.md "Capacity claims"), so two routings at once never
both take the last place. The
relay starts a workflow only after it reads the task's state in PostgreSQL: a task in a final state, or one whose
workflow already ran, never starts again, so an expired history cannot restart it (architecture, state ownership). The rows
of one task are delivered in insertion order, a delivery has a limit of attempts, and a `sent` row is closed to `done` once
PostgreSQL shows its effect: see "Delivery order" below.

`TaskWorkflow` keeps in memory: status, `revision`, counters (`attempt`, `rework`, `autoFix`), `executionId` and machine of
the current run (empty when no run is alive), `runSeq` and `sideRuns` (the counter of started runs and the live review or
settling runs, see "Runs, their roles and their ids"), worktree reference, `pauseRequested`, `stopping`, `endUnconfirmed`,
`resumeTo`, `runAllowance` (what the current run may still spend under the task's budget, "Run budgets"), `blockKind`, `blockHandler`, `blockReason`, `allowedAgents` (agents the owner allowed for this task), the map
`handled` (decision id to outcome), the settings snapshot, `regulationVersionId` (the version the current run
started with, stored as `task_runs.regulation_version_id`; rules are always read from the active version, G10 of
governance.md). Waiting for a decision or a dependency is `condition()` on this state: no worker is held and no timer
polls. Every state change is a call to `PersistTaskEvent` before the next step. Names in the database are the snake_case
forms (`block_kind`, `block_handler`, `resume_to`, `pause_requested`, `end_unconfirmed`). A standing task of an ordinary
session has no workflow (database.md) and none of this applies to it.

Main path by state (all moves follow the architecture's table; each arrow is one `PersistTaskEvent`):
1. CREATED: `PrepareTask` (loads task and requirements revision) then PLANNING.
2. PLANNING: planner run (a run of role `plan`, run number 1, the same machine activities as any run except that
   `UploadResults` is skipped; it is registered as a side run); `CreateChildTasks` creates children that are inside the
   requirements (D19). The scope check is in PostgreSQL; a proposal outside the requirements (`covers_empty`,
   `covers_unknown`) goes to BLOCKED `scope`. Input that no attempt can make valid goes to FAILED. Otherwise READY, with
   the created children in `childIds` and the proposals kept open for the owner in the `planned` event. A planner run that
   fails (reported failure, death, question, unclear, schema finding) is counted and retried within `attempt.max`; when
   the count is spent the task is BLOCKED `execution` (`plan_attempts_exhausted`). A usage limit the wait limit cannot
   cover is BLOCKED `usage_limit` and spends no attempt. No eligible agent keeps the task in PLANNING with one notice
   (`no_eligible_agent`, key `no_eligible_agent:<task>:plan`) until `wake`. The planner's selection attempt numbers are
   negative so they never meet the implementer's.
3. READY: `ResolveDependencies`; open dependencies go to WAITING_DEPENDENCIES, none go on to ASSIGNED.
4. WAITING_DEPENDENCIES: waits for the Signal `wake` (written by the database when a dependency settles, see "Wake-ups"); each wake re-runs `ResolveDependencies` (a read of PostgreSQL). A
   dependency that ended in a final state other than ACCEPTED goes to BLOCKED `dependency` (D15).
5. ASSIGNED: `SelectAgent`, `PrepareWorkspace`, `StartAgentExecution`. No machine or no eligible agent: stays ASSIGNED,
   `NotifyUser` once, as a notice to the chief engineer with the failed filters (the owner sees it only by the
   owner-load rule, BLOCKED kinds and exits below); the wait ends on `wake`, on `cancel` or on `allow_agent`.
   There is no timeout that moves the task (call: a silent wait is made visible by the notice, and `notice.repeatHours`
   repeats it, see Open, decided in its phase).
6. RUNNING: `MonitorExecution` until an outcome; then `CollectResults`, `UploadResults`. Outcome `finished` goes to
   VERIFYING (or PAUSED if `pauseRequested`); `died` starts a new attempt in the same worktree within `attempt.max` and
   budget limits (ASSIGNED, D16); `unclear` runs the read-only `InspectWorkspace` and settles to VERIFYING only when the worktree is clean and its head
   differs from the run's `baseCommit`; otherwise (or when the inspection fails) it goes to BLOCKED `execution`;
   `limit` to BLOCKED `usage_limit`; `question` to BLOCKED `agent_question` after the question gate (below); a
   non-retryable error to FAILED. The outcome is a typed value of `CollectResults` (below), not an exception.
7. VERIFYING: `RunAutomatedChecks`, then `RequestReview` (picks a reviewer of another provider than the implementer, D20, and
   takes its place on the machine; with every such reviewer full the task waits in VERIFYING, "Reviewer (D20)"; the review run is the same activities). Pass goes, after the base check (`CheckBaseMerge`, "The base moved" below: a base
   that moved with a conflict is REWORK_REQUIRED "base changed"), to AWAITING_APPROVAL; confirmed findings to REWORK_REQUIRED;
   `rework.maxRounds` reached to BLOCKED `rework_limit`. Details below. Input no attempt can make valid goes to FAILED.
8. AWAITING_APPROVAL: waits for a decision Update. `PublishArtifacts` runs only after ACCEPT, on the machine, by key,
   with the second press of D23 already recorded where the publication is the owner's (G15).
9. After a final state the workflow completes. `CleanupWorkspace` runs only through the owner's cleanup command or the chief engineer's grant (D24, G15),
   delivered as an outbox row of kind `cleanup`; nothing runs by itself.

### Runs, their roles and their ids

Every run is a first-class run: an implementer run, a review run, a settling run and a planner run each have a `role`
in the machine contract (`StartAgentExecution` carries `role`: `implement`, `review`, `settle`, `plan` or `generate` (contracts/run-roles.ts; the chief engineer's runs have their own roles, `decide_right` and `decide_block`, and never cross this contract), and the
`agentId` it runs as), their own execution id and their own record in the workflow state. The implementer's run is the
`executionId` and machine above; a review or settling run lives in `sideRuns` (execution id to role, agent and machine)
from its start to its confirmed end, written as a lifecycle event (`side_run_started`, `side_run_ended`). The review run
uses the reviewer agent `RequestReview` selected, never the implementer's, and the worker gives each role its own
worktree, so a reviewer never reuses the implementer's machine process or worktree. A review or a settling run reads only, so its
worktree is detached at the commit that holds the implementer's result (the head `InspectWorkspace` reads from the implementer's
worktree, after the worker committed what the agent left; agent-adapters.md "Worktrees"): the workflow calls `InspectWorkspace`, then
`PrepareWorkspace` with that commit as `baseRef` under the reviewer's own execution id, records the workspace with the run, and starts
the run in the worktree `PrepareWorkspace` answered (patch `review-workspace`: a history recorded before it started the reviewer in the
implementer's worktree). The implementer's later runs (rework, a new attempt) use the implementer's one worktree.

Every stop reaches every live run. A run is alive while `executionId` is set or `sideRuns` is not empty (rule L); every
decision that stops a live run (cancel, `revise_requirements`, a pause that must stop it) stops every `sideRuns` entry
on its machine and then the implementer's run, and the move waits for the confirmation of each. VERIFYING with `stopping` set goes to the stop path
at once, so a stop in the middle of a review stops the reviewer's run. A stop that a machine does not confirm leaves the
entry in `sideRuns`, and the stop is tried again.

Ids are never drawn at random in a workflow. Every id the workflow passes to an activity or to the state machine is a
version 5 UUID over a fixed namespace of a stable identity (the code is `workflows/stable-id.ts`, with a pure SHA-1
because workflow code cannot import `node:crypto`):

| Id | Identity |
|---|---|
| execution id of an implementer, review or settling run | task id, role, `runSeq` (a counter in the state, one per started run) |
| execution id of the publishing `RecordRun` | task id, `publish`, attempt |
| review id | execution id of the review run |
| notice id (`NotifyUser`) | task id and its dedupe key |
| lifecycle and decision event id | task id and `lifecycle:<eventSeq>` or `decision:<decisionId>` |
| routed-agent event id (`SelectAgent`) | task id and `select-agent:<task>:<attempt>` |

A workflow task that is lost and run again therefore hands the same id to the same object and a different id to a
different one. `PersistTaskEvent` is idempotent by (task, dedupe key) only; an event id that already belongs to another
event is a primary key violation and fails loudly, it is never replaced by a fresh id.

### Run outcome (machine contract 3)

`CollectResults` returns one value, a union on `status`; the contract validator refuses any other shape, so a worker that
invents an outcome fails at the boundary, not inside the workflow.

| `status` | Carries | Workflow handler |
|---|---|---|
| `collected` | the agent's report (final status, summary, `findingAnswers` for an open review) | `UploadResults`, then VERIFYING; a failed final status counts as `died` |
| `schemaFinding` | the report's schema problems | recorded as a finding, the run counts as `died` |
| `died` | reason | `attempts_exhausted` check: a new attempt (ASSIGNED) within `attempt.max`, then BLOCKED `execution` |
| `unclear` | reason | BLOCKED `execution` at once |
| `limit` | `waitSeconds` or null | known and within `limit.maxWait`: one `usage_limit_wait` notice, a durable timer to the reset, the same run again; otherwise BLOCKED `usage_limit`. Either way the run's `RecordRun` sets the agent's usage-limit gate (below) |
| `question` | question, inquiry id, token id, session ref | `AskQuestionGate`; a gated question that does not pass returns to the agent while attempts remain; else BLOCKED `agent_question` |
| `review` | verdict `pass`, `fail` or `inconclusive`, findings | review run only: see below |
| `settled` | per disputed finding `confirmed` or `dismissed` | settling run only: see below |

**The usage-limit gate.** A run that ends `limit` makes `RecordRun` set `agents.configuration.gateBlocked` and `gateResetAt` in the same
call, whether the task waits or blocks: one UPDATE merges the two keys (the other configuration keys survive), and an earlier
reset time never shortens a later one, so a retried activity cannot lift the gate. `gateResetAt` is now plus the output's
`waitSeconds`; when the output carried none it is now plus `limit.maxWait`, so the gate always ends. Routing and the
chief-engineer availability check read the gate with the clock (`now` is an input) and ignore one whose `gateResetAt` is
past, so the gate is over for them at the reset; the Control Worker's gate sweep (`control/gate-sweep.ts`, every 30 s) then lifts it
in the row (`gateBlocked` false, the other keys kept), because a task parked on the gate needs a write to wake it ("Wake-ups"). The block `usage_limit` is therefore decided with the agent still gated and the
chief engineer's retry finds it free after the reset. The owner is not notified by the gate; the notice rule of `usage_limit`
(only when no enabled agent of any provider can run) is unchanged.

Every run is recorded by `RecordRun` (by execution id, so a replay writes it once) with its status and error code and,
from the call that assigns it, the machine (`task_runs.worker_id`, the `workers` row the routing chose; written once, never
moved); `started_at` is the first call that is not `created` and `finished_at` the first call that ends the run (`finished`,
`failed`, `died`, `cancelled`; `unclear` is not an end), because the readers that ask whether a run is live test `finished_at`.
The worktree is recorded the same way: after `PrepareWorkspace` returns, the workflow names its result (repository, base
commit, path) in a `RecordRun` call before the agent starts, and `RecordRun` writes the `workspaces` row (the machine of the
run's worker, the branch of the run's role, state `prepared`) and `task_runs.workspace_id`; the row is `done` when the run
ends and `cleaned` or `kept` after a cleanup order. A run that has no machine on record has no worktree row and the call fails.
A review or settling run is recorded with the row role `reviewer` and no attempt number (the machine role `review`
or `settle`, kept in the `side_run_started` event, tells the two apart). `RecordReview` writes the review row, the finding
answers and the settling outcomes. `ChooseBlockHandler` decides the owner notice of a block (owner-handled kinds raise one
`task_blocked` notice; chief-engineer kinds raise none). It is the only source of a block's handler in the workflow (the default handler in
`blockTask` serves only the pure matrix tests). It is a pure function of its input: the workflow first calls `ReadBlockFacts`
(read only, decides nothing), which reads from data whether the chief engineer is available (and, for `usage_limit`, whether any
enabled agent can run), and hands the facts to `ChooseBlockHandler`, so a repeated call with the same input gives the same
answer (the read sits behind the patch `block-facts-read`; a history recorded before it replays the one old call). The engineer is available when the agent
named by the setting `chiefEngineer.agentId` (a placeholder until the position tables of phase 5) exists and passes the agent-level
filters of routing (the same functions `SelectAgent` uses: enabled, usage-limit gate not set, within the cost ceiling, an online
machine that runs its adapter) and has no open rights suspension. A spent usage limit or no online machine for the adapter
makes it unavailable until the gate resets (`gateResetAt` passes, see "Run outcomes") or the machine returns; task load and concurrency are not availability. An empty setting means unavailable. A
chief-engineer block with no available engineer is `waiting`. Review findings reach the workflow by a read of PostgreSQL
(D25); the spec asks for no other delivery. The contract version is 5 (5 added the `generate` role and the new `RunGpuJob` input and output, see "GPU queue" in agent-adapters.md; 3 added `role` and `agentId` to
`StartAgentExecution`; 4 added the planner's `dependsOn`); a machine of version 4 is still accepted (current and previous, api.md) for every activity except `RunGpuJob` and a `generate` run, which need 5.

### Verification, review and mandatory checks (D20, D25, D26)

- **Checks (D26).** A mandatory check that ends `not_run` first starts an agent run to repair its cause (tool path,
  missing file, a broken command), up to `autoFix.max` times; the check then runs again. A check still not run after
  that goes to BLOCKED `check_environment` with the reason, handled first by the chief engineer; it is never counted as
  passed and never ignored.
- **Reviewer (D20).** `RequestReview` selects an enabled agent whose provider differs from the providers of the
  implementer runs, that is not itself an agent of an implementer run, and whose declared `capabilities.roles`
  (agent-adapters.md, `getCapabilities`) lists `reviewer`. No spec line settled whether a planner may review; the rule is
  that any agent, a planner included, reviews only when its `capabilities.roles` lists `reviewer`. The eligible ones are
  ordered by agent id, and the first that **fits now** is picked (below).
- **A review is admitted like a routing.** The reviewer and the settler of a dispute are not routed by `SelectAgent`, but they
  occupy what a routed run occupies: the agent's concurrency, the machine's, and a machine-exclusive adapter (one Codex job per
  machine, `F/adapters/machine-exclusive.ts`). The review runs on the implementer's machine (its worktree is there), so
  `RequestReview` takes the reviewer's place on that machine in one transaction under the routing lock, the way `SelectAgent`
  does (database.md "Capacity claims"): it reads the load, applies the same capacity filters (`capacityFilter` of
  `F/control/routing.ts`: project, agent, machine, machine-exclusive) to each eligible reviewer in order, and the first that
  fits gets the task's claim, which **replaces** the implementer's (the implementer's run is over; a task holds one place). The
  claim key is `review:<task>:<round>`, so a retry of the step finds its claim and claims once. Independence (D20) is applied
  before the capacity: a same-provider agent with room is never a substitute for an independent one that is full. When
  reviewers exist but none fits, the answer is `wait` and the task **parks in VERIFYING**, with no run started and no activity
  retried: it gets one notice (`no_eligible_agent`, key `…:review`), and the workflow waits for a wake or a decision Update and asks
  again; it also leaves the wait when the task is stopped, paused or cancelled. A wait is not a block and has no timeout: a
  Codex job of another task that lasts hours costs the waiting task hours of waiting, never BLOCKED. The settling run of a dispute
  (D25) takes its place the same way before it starts (`RequestReview` with `settle`, key `settle:<task>:<round>`, the only
  candidate being the reviewer that raised the dispute, so the same reviewer settles) and waits in RUNNING (patch `review-capacity`).
  Both waits are parked points of the driver (patch `review-wait-parked`), like the waits of `assign` and `plan`: each wake costs
  history (signal, workflow task, `RequestReview`), and a wait with no timeout has no bound on wakes, so the run continues as new
  while it waits. After the roll-over the step is asked again from the carried state (the checks run again, the notice has a
  stable key, a collected dispute is collected again) and the wait is re-entered with a fresh nudge count. A wake that finds the
  roll-over due does not start a `RequestReview` call: the roll-over is taken with no activity in flight
  (`tests/task-review-wait-rollover.test.ts`; the old, unparked history is `tests/replay/recorded/review-wait-unparked.json`).
  The adapter's own refusal (`Busy`, retried as above) remains for what no claim covers (a job the factory does not know of, a run
  whose row ended before its process did); it is bounded by the start's schedule-to-close and `retry.infra.maxAttempts` like any
  retried machine error. The chief engineer's runs are outside this rule on purpose: they run on the control side, in an empty
  folder, with no worker machine and no row in the machine's load (`F/control/activities/engineer-run.ts`). When the reviewer's usage limit is spent, the task stays VERIFYING with the reason "waiting for the
  reviewer's limit" and one notice to the chief engineer, and the workflow sleeps until the known reset time (`limit.maxWait` caps one sleep;
  without a known reset time the task goes to BLOCKED `usage_limit`). When no such agent exists the task goes to BLOCKED
  `check_environment`.
- **Findings (D25).** Each review finding has a kind: `defect`, `requirement_change`, `suggestion`. The implementer's
  next run answers every `defect`: `accepted` (it is fixed in the rework, confirmed) or `disputed`. A disputed technical
  finding goes to one fresh settling reviewer run (not an implementer run, `disputes_review_id` set) whose outcome is
  `confirmed` or `dismissed`, and that is final. A dispute about requirements, scope or cost goes to the owner as BLOCKED
  `scope`. A `requirement_change` or `suggestion` never blocks acceptance: it becomes a proposal row for the owner.
  Confirmed findings send the task to REWORK_REQUIRED, bounded by `rework.maxRounds`.
  The review is a run of the `review` outcome; the settling run returns `settled`. A technical dispute is settled once; all
  dismissed goes on to VERIFYING, a confirmed one to REWORK_REQUIRED (or BLOCKED `rework_limit` at the bound). The answers and the
  outcomes are rows of `review_finding_outcomes` (`accepted`, `disputed`, `confirmed`, `dismissed`, `owner`).

### The base moved (spec 9.2, governance.md G20)

Tasks of one project run in parallel, each on its own branch started at the project's default branch. The target moves when
another task's pull request is merged, so a result that passed its review may no longer merge. The owner's decision is "to
rework": both tasks run, the factory finds the conflict before the owner is asked, the implementer carries its
work over itself, and the owner never merges by hand. Nothing is overwritten: no reset, no force push, no deleted work.

- **Where it runs.** In VERIFYING, right after a review passes and before the move to AWAITING_APPROVAL (`runReview`, behind the
  patch `base-check`), the workflow calls `CheckBaseMerge {branch, target}` on the machine that holds the branch; `target` is the
  project's default branch, the base of the pull request. This is the last moment a task can still go to rework: ACCEPTED is final.
- **What the worker does** (`checkBaseMerge`, worker/git/workspace.ts, behind the gated Git and the config guard). It fetches
  `refs/heads/<target>` of the repository's default remote with the worker's own credential (`runRemoteGit`, the sealed shell
  repository: no repository config is read; the objects go into the repository's store) and merges the task's head onto the
  fetched tip in memory with `git merge-tree --write-tree` (`runShellGit`, attributes pinned to an empty tree). The merge is the one a
  pull request makes. It touches no worktree, index, branch or remote.
- **Result kinds.** `clean {tip}`: the commits merge onto `tip`. `conflict {tip, paths}`: they do not; `paths` are the files Git could
  not merge (content, modify/delete, add/add), sorted. A remote that cannot be read, or a target the remote does not have, is not a
  result: it is a Git failure raised as the retried kind (`HeartbeatTimeout`, class workerLost), bounded by the activity's
  schedule-to-close; exhausted, it is BLOCKED `execution` like any machine failure, never a rework round and never an approval.
  On a conflict the tip is also kept in the repository under `refs/factory/base/<branch>`, so the implementer, which has no network
  of its own, can merge it.
- **Into the lifecycle.** A conflict commits the event `base_changed {round, target, tip, paths, limit}` and moves the task from
  VERIFYING to REWORK_REQUIRED with `rework` + 1 (the round counts against `rework.maxRounds` like a failed review). When the
  limit is spent the same event (`limit: true`) is written by the move to BLOCKED `rework_limit` with the reason "the base
  `<target>` changed (conflicts: ...)": the existing limit behaviour, the chief engineer first, `raise_limit` as before. REWORK_REQUIRED
  goes to ASSIGNED and the rework run works in the same worktree and branch as every later run of the task.
- **What the reworking agent gets.** The brief of an implementer run holds the section "Base changed" while the newest of the
  round's events (`base_changed`, `rework_required`, `check_repair`, `review_passed`, `run_finished`, `run_unclear_settled`) is
  `base_changed`: the target, the tip, the ref that holds it and the conflicting paths, and the instruction to merge that commit into
  its own branch (`git merge`, never a rebase, a reset or a force push), resolve those paths keeping what both sides meant, and
  commit. The run answers by the usual report. A dying run of the round gets the same section again.
- **The review after the rework.** Unchanged rule: the rework run ends in VERIFYING, which is a whole round (the checks, then a
  fresh reviewer run, `round = rework + 1`). The pass of the first review was for a commit that is no longer the head; the merge
  the implementer made is new work and is read by a new review. The check runs again after that pass, so a base that moved again
  sends the task to rework again, within the limit.
- **At the approval** (patch `approval-base-check`). The owner's approval can come hours after the check, while other tasks publish,
  and ACCEPTED is final, so the same check runs again before the task becomes ACCEPTED. The `approve` Update (an Update with no
  lifecycle, `decisionsOnly`, keeps the old immediate effect) is applied as an `approval_pending` effect: the event `decision_approve`
  is written with `from` and `to` AWAITING_APPROVAL, the decision's outcome is `applied`, and the memory holds the decision id in
  `pendingApproval` (a second `approve` meanwhile is refused `not_allowed_in_state`; any move out of AWAITING_APPROVAL, such as a
  reject, a request for changes or a pause, clears it). The driver then runs `CheckBaseMerge` as before the owner:
  - clean, or nothing to check (no machine, no repository): event `approval_confirmed {decisionId}`, ACCEPTED, then the publication.
    The commit of this event carries the effect `approval`: in its transaction `PersistTaskEvent` writes the `task_approvals` row of the
    decision, naming the review of the task's latest round, before the status change, and the database refuses ACCEPTED without a row whose
    review is still a passing, independent, latest review (database.md "One rule for every review a decision relies on"). A task with no
    such review fails the write with `ApprovalEvidenceMissing`, a data conflict the lifecycle waits out with the notice of "Operations";
    the same effect rides on the decision handler's immediate `approve` of a history without the base check;
  - conflict: the approval does not take effect. The same event `base_changed` (`from` AWAITING_APPROVAL), the same rework round and
    limit as before the owner, the same brief section; at the limit BLOCKED `rework_limit`. The owner gets one `decision_refused` notice
    (dedup key `decision-refused:<decision id>`, the existing notice of a decision that did not take effect), written after the move;
  - a target that cannot be read: the retried class of "Result kinds"; exhausted, BLOCKED `execution` (reason "approval base check: ..."),
    which spends the approval. After the block is resolved the task follows the exit of `execution` and the owner approves again; an
    approval is never taken silently (no `approval_confirmed`, the block is the record).

  AWAITING_APPROVAL therefore has the exit BLOCKED (migration 0024; the table `task_transitions` is immutable otherwise). Nothing
  after ACCEPTED can find a conflict except a target that moves between the second check and the push, a window of one call; the
  publication pushes without force and the pull request would show it.
- **Measure.** `act.CheckBaseMerge.S`, `.Q` and `.C` are settings like every machine activity's; the measurement program times the
  call (measure/machine-cases.ts) and the Control Worker does not start without them.

## Retry classes (spec 5.5)

Classes follow the architecture's error table; settings `retry.<class>.maxAttempts|initialInterval|backoffCoefficient|
maxInterval`. Agent died, limit, question, unclear are typed return values, not exceptions: Temporal retries only
infrastructure faults. A new agent attempt is a workflow loop bounded by `attempt.max` and budget.

A missing or wrong machine setting or machine state is `infra`, never `invalid`: a worktree, repository or adapter that is gone, a
`repoRoot` that is not a repository top level, a remote that the worker settings do not name (the repository's `defaultTarget`
is a server setting, the remotes are the machine's: Git layer `RemoteMissing`). Only a wrong argument of the call is `invalid`.

| Class | Temporal retry | Error types | Exhaustion |
|---|---|---|---|
| `infra` | yes, bounded by schedule-to-close | `DbUnavailable`, `ApiUnavailable`, `NetworkError` | BLOCKED `execution`, notice to its handler |
| `workerLost` | yes, same machine queue; first step is a lookup | heartbeat timeout | BLOCKED `execution` |
| `agentDied` | no; workflow loop | outcome `died` | BLOCKED `execution` after `attempt.max` |
| `unclear` | no | outcome `unclear` | BLOCKED `execution` at once, after the inspection |
| `usageLimit` | no; workflow sleeps until the reset time when known (`limit.maxWait`), a durable timer, then runs again | outcome `limit` | BLOCKED `usage_limit` |
| `invalid` | no | `ValidationError`, `PermissionDenied`, `BudgetExceeded`, `BadInput` (non-retryable) | FAILED when no attempt can make the input valid (only in PLANNING, RUNNING and VERIFYING); otherwise BLOCKED `execution` (permission, budget) or `scope` |
| `external` | only after checking the target by idempotency key | `PublishFailed` | BLOCKED `execution` |
| `resource` | yes, on the same queue, later; the activity looks the job up first and the retry uses a new generator job id. It is not an agent attempt: `attempt.max` counts workflow loops, and a retried activity is not one | `ResourceExhausted` (a generator out of GPU memory: ComfyUI's `OutOfMemoryError`, `RunGpuJob` only) | BLOCKED `execution` when the activity's schedule-to-close or `retry.infra.maxAttempts` runs out, with ComfyUI's own message as the reason |
| `physical` (D34) | **never**: maximum attempts 1, no activity or workflow retry | a command to a robot, a stop request, a lease change | an unknown outcome is BLOCKED `physical_unknown`; a refusal by the runtime is a typed result, not an error |

**A transient cause is never a non-retryable kind.** A worker raises a retried kind (`infra` or `workerLost`) for what
may pass by itself: a refusal of the Git gate (a run of the worktree still alive, a process table that cannot be read, a
unit not yet verified dead: "Git waits", `worker/git-gate.ts`), a Git failure that is not the caller's (a lock, a busy
disk), an unclear adapter answer, a start of a machine-exclusive adapter while another job of it has not ended (`Busy`: a race
that no capacity claim covers, such as a job the factory does not know of; the reviewer and the settler meet the live Codex job
of another task not here but in their claim, "A review is admitted like a routing" below, and wait for it without a start),
an unreachable server. Only `GitGateRefused` for a worktree the worker never prepared is
permanent (`ValidationError`). The kind is picked from the activity's error list in its contract (`fitKind`,
`worker/activities/wrap.ts`): the cause's own kind when listed, else `HeartbeatTimeout`, else another retried kind, and
never `external` (`PublishFailed`), which the lifecycle does not retry. So every machine activity lists at least one
retried kind (`PublishArtifacts` lists `HeartbeatTimeout` for this); `tests/worker-transient-refusal-class.test.ts` checks
every activity against every transient cause. The retries are bounded by the activity's schedule-to-close (`act.<Activity>.C`)
and, when set, by `retry.infra.maxAttempts`; when they run out the activity fails with the last refusal as its reason
(`PublishArtifacts`: the `publish_failed` event and a failed run row, the task stays ACCEPTED). A repeated `PublishArtifacts`
is safe: it looks the remote branch and the pull request up by key first, pushes without force, and a repeat after a partial
publication finds what was done.

Every exhaustion into BLOCKED goes to the handler of its kind first (below): the chief engineer, unless the cause needs
the owner.

**An exhausted activity never ends the workflow.** A control activity (a local activity of the lifecycle: a commit, a
notice, a lookup) whose Temporal retries ran out raises an activity failure into the workflow. The workflow does not
fail on it, and neither does it give up: the main loop catches the failure and settles it. When the state may be blocked
(not stopping, not CANCELLING, and BLOCKED is one of its exits) it tries to commit BLOCKED `execution` with the failure
as the reason; a failure of that commit is the same outage again. Otherwise (CREATED, READY, REWORK_REQUIRED, CANCELLING,
a stop in flight) it only waits. Either way it waits a durable timer and tries again; the state stays reachable meanwhile
(the driver is parked, so a decision, a cancel or a force_close is handled and ends the wait). The block's notice and the
publication tail (the task is already final or already blocked there, so a repeat of the caller would fail its guard) wait
for the database the same way without a state change. The wait has no attempt limit, because the database coming back is
the only exit and no state change is possible without it. The timer is one `infraPace` (the schedule-to-close of
`PersistTaskEvent`, at least one second) for the first round and doubles each round up to 16 paces (`BACKOFF_CAP_FACTOR`).
Why a backoff: one failed round writes 6 history events (workflow task, timer start and fire, local-activity markers;
measured, on top of a baseline of about 41), so the server's 51,200-event limit, which terminates the workflow, is spent in
8,526 rounds: about 2.4 hours of outage at a fixed one-second pace, and about 38 hours at the 16-pace cap. A cap alone is a
longer fuse, not a bound (the principle is that an outage of any length never ends a task workflow), so the wait stretches
further once the history is under pressure (below). The same wait serves the lifecycle and the decision handler; the
schedule is behind the patches `infra-backoff` (a history recorded before it waited a fixed pace) and `infra-stretch`.
A bug that is not an activity failure fails the workflow task, not the execution: Temporal retries the task, and the
history stays replayable.

**Unbounded outage.** Waits in a parked driver roll over (Continue-As-New below) and so cost no history for good. Three
waits are not parked: the decision handler's write of its outcome (it holds the mutex, and a handler in flight forbids
the roll-over), the lifecycle's notice of an owner block, and the publication tail. A long outage would pile history on
them with no way out. Their schedule therefore carries a second stage, the history-pressure stretch (`createBackoff` in
`task-lifecycle.ts`, `historyPressed` in `rollover.ts`): once the history is pressed (the server suggests
Continue-As-New, or `history.maxEvents` is passed) each further wait doubles beyond the 16-pace cap, at most
`STRETCH_MAX_DOUBLINGS` (20) times, so the rounds that remain cost a vanishing share of the limit (about 120 events for
all twenty doublings; one more doubling doubles the outage that fits). The stretch reads only `historyLength` and
`continueAsNewSuggested`, which replay returns as recorded, and its patch is evaluated only when the history is pressed,
so its marker appears only in histories that reached the pressure. Trade-off: under pressure the delay between the
database coming back and the workflow noticing grows to about the length of the outage so far; the owner's decisions are
not delayed by it where the driver is parked, and a decision handler waits for the database anyway. The count is checked
by `task-infra-outage-unbounded.test.ts`: time skipping, `history.maxEvents` of 300 standing in for the server limit
(the test server does not enforce 51,200), and an outage of 50 virtual minutes on the decision handler and on the owner's
notice (the old schedule reaches about 1,100 events there, the new one stays within 540), plus a regression for the parked
wait. The publication tail uses the same wait function and is not exercised separately.

A data conflict (`StaleProjection`, `DedupeKeyConflict`: the write is refused because of what the rows say, not because the
database is away) cannot cure itself: the memory never re-reads the row, and the BLOCKED commit carries the same stale
baseline, so it is refused too. The workflow therefore keeps waiting at the same backoff, and after the ramp (1 + 2 + 4 + 8
paces, so a conflict that a decision resolves in the meantime stays quiet) tells the owner once with an
`infrastructure_unavailable` notice (dedup key `data_conflict:<task>:<type>:<event seq>`). It converges when the row returns
to what the workflow expects (an operator repair) or a decision moves the task. There is no automatic reconciliation of the
memory from the row: that is a known limit, and the notice is the way out of silence.

The decision handler holds the task's mutex while it waits for the database. The consequence is limited to that task: its
other Updates and its lifecycle commits queue behind the wait (they could not write either), and its continue-as-new waits
for the handler to finish. Other tasks have their own workflows and are not affected, so the mutex is not released.

A `failed` outbox row of a task is the owner's to close or requeue (below) and keeps blocking the later rows of that task,
a force_close included: skipping a lost row would break the order, and the spec has no exception. The rows that used to
fail for that reason were the ones delivered to a workflow that an exhausted activity had ended; with the rule above that
cause is gone.

## Run budgets (spec 17)

The owner's decision: **pause and notify**. When a run exhausts the token or money budget, the run is stopped, the task is
PAUSED and the owner gets exactly one notice (`budget_exceeded`); the owner then decides through the ordinary pause
semantics (while PAUSED only `resume`, `cancel`, `add_feedback` and `revise_requirements` apply): resume with more budget
(a new policy version, an owner action with two presses and an `audit_log` row) or without it, or cancel. A budget crossing is
never BLOCKED and never FAILED, so the chief engineer does not handle it. Code: `contracts/run-budget.ts` (the rules),
`control/activities/select-agent.ts` and `control/routing.ts` (the check before a start), `worker/activities/execution.ts`
(the check on every status read), `workflows/task-lifecycle.ts` (the pause and the notice).

- **Where the budget comes from.** The `max_tokens` and `max_cost` of the project's effective policy (the latest version, else
  the global one; database.md "Policies"). An unset column is no limit and there is no default, so a task under no policy or a
  policy without them is unaffected: no query, no filter, no allowance. The spend counted against the budget is the root task's
  tree (the task and all its descendants), the same sum the child-task check of D19 uses.
- **Where the spend is kept.** `task_runs.usage_metrics`, written by `RecordRun` from the `usage` that every outcome of
  `CollectResults` carries (agent-adapters.md "Usage metrics per adapter"), for the implementer, planner, reviewer and settling
  runs alike: `tokens_in`, `tokens_out`, `wall_seconds`, and `cost_estimate` only for a priced agent. A figure the provider did not
  report is **absent, never 0**: the run is unmeasured for that figure. A run stopped by the budget records the usage the stop was
  decided on. A run that was stopped by the owner or lost has no figures and counts as unknown.
- **Priced and subscription agents.** An agent is priced when it declares a cost per run (`capabilities.cost`, the number routing
  already reads). A subscription agent declares none: **a cost is never invented for it** (its `usage_metrics` has no
  `cost_estimate`, whatever the adapter estimated), and **no token or cost budget applies to it**; its wall time (`run.maxSeconds`
  of each run, enforced by the runner) and the number of its runs (`attempt.max`, `rework.maxRounds`) bound it. Its tokens and
  wall time are still recorded.
- **Unknown is not zero.** The spend is a sum of the figures that were reported plus a flag per figure (`tokensUnknown`,
  `costUnknown`) when some priced run reported none, so it is a lower bound. A lower bound that already reaches the limit proves a
  crossing; a lower bound below it proves nothing, so an unknown spend never stops a start or a run, and is stored and shown as
  unknown (the `budget` of the routing decision). A lost request whose cost the docs fix at a worst case (the OpenAI adapter,
  agent-adapters.md) is counted at that figure by the adapter and arrives as a reported figure.
- **Before a start.** `SelectAgent` (the implementer's selection and the planner's) reads the budget under the routing lock and
  filters every priced agent with `run_budget` when the spend has reached a limit (`spent >= limit`, the comparison of D19); a
  subscription agent passes it. The decision stores the `budget` it was made under (the limits, the spend, and the `reserved`
  tokens and cost, below). The reviewer's and the settler's start is no routed start: the budget is not read for it (their spend is
  recorded and counted at the next start of a priced run).
- **Reservations.** The budget bounds the whole tree, so the allowance a run is granted accounts for what the other live priced runs
  of the tree may still spend: the limit less the spend less the **reservations**, never below 0 (`allowanceOf`). A granted
  allowance is a reservation: `SelectAgent` writes it with the capacity claim of the decision (`capacity_claims.reserved_tokens`,
  `reserved_cost`; database.md "Capacity claims"), in the transaction that holds the routing lock, and reads the reservations of
  the tree's other live claims together with the spend in one statement. N sibling tasks that start priced runs together therefore
  see each other's grants and together are granted at most what is left; a priced run granted the whole remainder reserves all of it.
  The reservation lasts as long as the claim: the end of the run (or the task leaving the places it holds) releases it, and the run's
  actual spend, as `RecordRun` stored it, counts from then on; a run that reported no figure is unknown, never zero. A start whose
  every priced agent is refused because the whole remainder is reserved and none of it is spent fails with the filter
  `run_budget_reserved` (`NoEligibleAgent`: the task stays ASSIGNED or PLANNING and waits like one refused by a capacity limit). The
  end of a run wakes the waiters of its project, so it asks again and gets what that run did not spend, or is paused when the run
  spent it all (`run_budget`). A subscription agent has no price: it reserves nothing and is never refused by a reservation. A stored
  decision that is claimed again (a retry whose claim was released meanwhile) is granted again under the reservations of that
  moment, never with the allowance it was stored with. When every agent that failed failed on
  `run_budget`, `SelectAgent` fails non-retryably with `RunBudgetExhausted` (the decision is stored first, like `NoEligibleAgent`),
  and the workflow pauses the task from ASSIGNED or PLANNING (`resume_to` is the state it was in), commits the event
  `run_budget_exhausted` and raises the notice. The workflow counts the selection, so the resume selects afresh: a resume without
  more budget is checked again, paused again and not announced a second time; a resume after the policy was raised starts the run.
- **During a run.** The chosen priced agent's decision carries an `allowance` (the limit less the spend and the reservations, never below 0; null where
  there is no limit), kept in the workflow state. `MonitorExecution` takes it as the optional `budget` of its input (absent when
  neither limit is set, so a machine of the previous release keeps working until the owner sets a budget), compares the usage the
  adapter reports on every status read (`getStatus`) with it, and returns `state: over_budget` with that `usage` at the look that
  crosses, without waiting for the end of the run. A figure the run has not reported crosses nothing. The workflow then records the
  run (`cancelling`, error code `budget_exceeded`, the usage), sets `stopping` with `afterStop` ASSIGNED and `pauseRequested`, and
  the ordinary stop path (`StopExecution`, every stop reaches every live run) ends the run and lands the task in PAUSED with
  `resumeTo` ASSIGNED; the run row ends `cancelled`. A priced planner's run is cut the same way on the allowance of its own
  selection (patch `plan-budget`): the machine is given it as the `budget` of `MonitorExecution`, and a run that reaches it is
  recorded (`cancelling`, `budget_exceeded`, the usage), stopped as a side run of the task, and the task lands in PAUSED with
  `resumeTo` PLANNING (the event `run_budget_exhausted` names `where: plan-run`); the owner's resume plans again, and a start the
  spend now refuses is paused as before the run. The reviewers' and the settlers' runs are not cut mid-run (they are no routed start
  and have no allowance; their spend is recorded and counted at the next start, and a pause of a side run of a task that waits for
  its verdict has no resume point of its own).
- **Exactly one notice.** The notice id is made of the task and the dedupe key `budget_exceeded:<task>:<policy id>` (one crossing
  is one task under one policy version), and `NotifyUser` returns the stored row for a repeated id and bumps nothing, so a retried
  activity, a replayed workflow task, a second pause by a resume with no new budget and a Control Worker restart raise it once.
  A raised budget is a new policy and so a new crossing. The notice is written after the pause is committed and repeated until it
  is written (the same wait as the notice of a block). The event `run_budget_exhausted` that the notice points at names the limit
  that was crossed (tokens, cost), the limits, the spend and which figures are unknown; it never states a cost for a subscription
  agent.

## BLOCKED kinds and exits

`blockKind` is set when the task enters BLOCKED and decides the exit (architecture). The decision is `resolve_block` with
a choice; a choice that does not belong to the kind is refused `block_kind_mismatch`. Before blocking, agents try to
settle a technical cause (D18).

**Who handles a block first.** The task also carries `blockHandler` (`chief_engineer` or `owner`, `tasks.block_handler`),
set with the kind by a rule in code when the task enters BLOCKED. Every kind enters with `chief_engineer`, `scope` and
`agent_question` too (the owner's decision of 1 Dec, governance.md G18), unless the kind or the cause is on the owner's list.
The five kinds (`dependency`, `execution`, `usage_limit`, `check_environment`, `rework_limit`) and the physical kinds
`safe_stop`, `physical_unknown` and `maintenance` enter with `chief_engineer`, and `quarantine` with `owner`, unless the
cause needs the owner: a requirement, the scope, a cost, a dangerous operation, or an
owner's own credential such as a login; then they enter with `owner`. A routine qualified physical action is not a
dangerous operation and asks no owner (robotics.md, Ordinary physical work needs no owner); a `physical_unknown` is the
chief engineer's even when a person might have to look: a person is asked only when no allowed observation remains, and
then as a dependency with the smallest human part, not as the owner's decision. A start that may have people in the
zone, or that has nobody attending and no valid unattended policy, is no new kind: the task stays ASSIGNED and waits for
the person's start press or the owner's two-press confirmation listing each open reason (robotics.md "People in the zone,
and attendance" and Table 2; `people_may_be_present`, `unattended_policy_missing`). The engineer's resolution is a `resolve_block`
decision row with its run (`engineer_run_id`) and channel `api`, applied by the same handler as the owner's. The choices
are those of the kind, except one that raises a cost, token or time budget or does a dangerous operation: that is the
owner's (`422 owner_only`). The engineer's extra choice `call_owner` leaves the status as it is, sets
`blockHandler = owner` once and raises the owner's notice. The owner may resolve any block and wins over a concurrent
engineer resolution: the row version decides and the loser is refused `block_handled`. A `usage_limit` block reaches the
owner only when no enabled agent of any provider can run. With the chief engineer unavailable the block waits and nobody
is told (G13). Leaving BLOCKED clears the handler. The owner hears of the five kinds only by `call_owner` or when the
block entered as `owner`; this is the whole of the owner-load rule for blocks, kept by the check `block-owner-load`.

**The question gate (G9, governance.md).** When the registry is on, `agent_question` and BLOCKED `scope` raised by an
agent's question go through the gate on the server before the owner is asked: the question needs an inquiry id of the run,
a verdict on every found record, and a second search by the real text. A failed check or a verdict
`applies` sends the found records to the agent in a new run of the same attempt budget (`attempt.max`); when that budget
is spent, the task goes to the owner with the question and the records. The other kinds (`dependency`, `execution`,
`usage_limit`, `check_environment`, `rework_limit` and the physical ones) are not questions of an agent: they never pass the gate and go to the
chief engineer first (above). After `registry.gateTimeoutMs` the question passes (fail open), so a down
registry never holds a task. The owner's answer to the poll is recorded as a registry record by the API from the press
(not by the workflow), and the next run's inquiry finds it.

| Kind | Entered when | Handled first by | Choices | Exit |
|---|---|---|---|---|
| `scope` | plan or finding outside the approved scope; a dispute about requirements, scope or cost | chief engineer (G18; the owner when it is a cost) | `answer` | PLANNING |
| `dependency` | a dependency ended without ACCEPTED (D15) | chief engineer | `remove_dependency`, `replace_dependency` (a new dependency inside the project) | READY |
| `execution` | infra or worker faults exhausted; attempts or budget exhausted; unclear state the inspection settled nothing (D16); a failed publication | chief engineer | `retry`, `raise_limit` (when the cause is a limit; the owner's if it raises a cost) | ASSIGNED |
| `usage_limit` | agent limit with no known reset time, or beyond `limit.maxWait` | chief engineer; the owner only if no enabled agent of any provider can run | `retry` | ASSIGNED |
| `agent_question` | the agent asked (after the question gate) | chief engineer (G18; the owner when it asks for an operation of the owner's list) | `answer` | ASSIGNED |
| `check_environment` | a mandatory check could not run after repair (D26); no reviewer of another provider (D20) | chief engineer; the owner when the fix is an owner's credential or a cost | `retry` (after the cause is fixed, for example an agent enabled) | VERIFYING |
| `rework_limit` | `rework.maxRounds` reached | chief engineer | `raise_limit` (the owner's if it raises a cost) | REWORK_REQUIRED |
| `safe_stop` (D34) | a safe stop of the platform: a request, a safety event or a lost link | chief engineer | `release_after_check` (a new hardware check, then a new permission), `call_owner` | ASSIGNED, never a retry; the platform is `stopped` until checked |
| `physical_unknown` (D34) | the real physical state is unknown after a command, a restart or a lost link | chief engineer; a person only when no allowed observation remains, then a dependency with the smallest human part, never the owner's decision | `observe` (read the real state first), `call_owner` | ASSIGNED with a new action formed from the observed state; the platform leaves `unknown` only by observation |
| `maintenance` (D34) | repair, calibration or a part change; power isolated | chief engineer (or the handler the record names) | `finish_maintenance` (calibration and check recorded) | ASSIGNED after a new check and a new permission |
| `quarantine` (D34) | after an incident: the platform cannot take a lease | owner (the notice is on the critical list) | `release_quarantine` (owner only) | ASSIGNED after a new check and a new permission |

**Physical kinds (D34, [robotics.md](robotics.md)).** They are new `blockKind` values, no new task state. Their exit is
always ASSIGNED and never the old attempt: no physical operation is retried (below), and a lease, a qualification and the
runtime's own checks are asked again. A release from them is refused only for a missing self check of this boot or a
pending re-enrolment (`release_requires_check`), never for an unconfirmed state (robotics.md Table 1). A platform in `reserved` (equipment busy, charging) does not block the task: it
stays ASSIGNED with the reason and its queue position.

A block whose handler is the chief engineer also has the choice `call_owner` for it (the status stays, the handler
becomes the owner), and the owner may resolve any row. A block entered as `owner` (a cause that needs the owner) shows
the owner as its handler from the start and the engineer has no choice on it.

**A right request (G7, G13-G17, D31, governance.md "Rights").** A run that needs a right it does not have asks the check
and waits for the answer without holding a machine; the task stays RUNNING or VERIFYING, and the right request adds no BLOCKED kind.
The wait for the chief engineer is a run of role `chief_engineer`, and its server steps are loop steps of the Control Worker (below). Each
step of the answer is its own immutable `right_answers` row (the chief engineer's, the code's, the owner's), so
`call_owner` is not the final word: the owner's answer is recorded as a further row and the grant points at the row that
gave it. Only the answer `call_owner` (and a request on the owner's list, G15) goes through the gate above and reuses
BLOCKED `agent_question`. An unavailable chief engineer (limit, outage) leaves the request waiting: no BLOCKED, no notice
to the owner, nobody else answers; the client shows the waiting requests, and each is answered once when it is back. A
run of the chief engineer for an ordinary session belongs to the project's standing task (database.md), which has no
workflow: the request and its answer are rows only. A grant belongs to one participant of the task: the next attempt
keeps it, a finished or died run does not end it, and it ends with the task, by the owner's revocation, or at once by a
critical event (`ended_by = 'critical'`, written with the suspension in one transaction).

**Assessment, terms of limits and replacement (D32, [personnel.md](personnel.md)).** No workflow is added. Facts are
written by the Control Worker as local activities at the end of a run, a check or a review (`RecordPersonnelFact`, keyed
by the event key). The assessment cycle and the end of a limit's term are a loop in the Control Worker process, like the
outbox relay: it computes assessments, files incidents and lifts a limit whose term ran out, each as a local activity
with its own key, so a repeat after a crash returns the stored result. A run of the chief engineer or of the
independent evaluator is a run of its own role; the evaluator's server steps are local activities (D28), the chief engineer's are loop steps. The critical reaction
(stop the run, close the rights, notify the owner), from phase 4, is no workflow step: it is one transaction of the
control component (`af_control`): the suspension, the grants ended `critical`, the tokens revoked, the audit row
`rights.suspend`, the outbox order `stop_run` (the run killed by its identity, whole tree) and the notice to the owner,
with the same `StopExecution` activity carrying out the `stop_run` order at once on the machine's queue, and the worker's
heartbeat answer as the second way when Temporal cannot be reached; the relay's effect closes the order on the one
confirmation either way leaves (database.md, Where a right can live, and "Orders of the outbox" below); the `notify` order is
closed by the relay and the notice is read from the outbox row. It never waits for a workflow or the Temporal server: the
transaction commits first, and a Temporal failure only leaves the heartbeat way. A measure or a replacement decided by the owner is an ordinary recorded decision read by
`ReadDecision`. Nothing is added to the
operation matrix and personnel adds no BLOCKED kind.

Cancel is open to every kind. The owner's feedback and revision are open too (matrix below).

## Activities (spec 5.2 and the architecture's own)

Timeouts per activity are settings `act.<Name>.<kind>`: S start-to-close, Q schedule-to-start (machine queues only,
bounds the wait for a machine), H heartbeat, C schedule-to-close. "Key" is the idempotency key.

**Server steps are local activities (D28).** Rows marked `local` run inside the Control Worker process that runs the
workflow task: no activity task is created, so nothing can be polled or answered by another certificate. The Control
Worker sets `enableNonLocalActivities: false` and workflow code reaches these steps only through
`proxyLocalActivities`. Consequences:
- A local activity may run again after a crash of the Control Worker, also with one attempt allowed, so each write is
  idempotent by its key. The call that repeats a recorded write returns the stored result.
- It is short: `act.<Name>.S` of a `local` row stays below the workflow task timeout (a check derives the bound from the
  setting). Anything long belongs to a machine activity.
- A wait longer than `localRetryThreshold` becomes a server timer, so a PostgreSQL outage holds no worker.
- `MachineLivenessWorkflow` follows the same rule.
- `RecordPrecedent` is a local activity for the same reason: the registry write is a server step, and no machine
  certificate can answer it. It exists from phase 3; the registry itself (phase 2) works without it.
- A machine activity's result is data about a run. No machine result is read as a decision of the owner.

**Loop steps: the chief engineer's two steps.** `AskChiefEngineer` and `AnswerBlock` are not Temporal activities. No workflow
schedules them: a loop of the Control Worker process (the block loop for `AnswerBlock`, `control/block-answer-loop.ts`; the
rights request loop for `AskChiefEngineer`, `control/rights-request-loop.ts`) calls each as a plain function, so no workflow task contains the call. The catalog gives them the place `loop`:
- **The rights request loop** lists the right requests that have no `right_answers` row (a request of a deleted handling task is left out; a
  `call_owner` row is already an answer and waits for the owner, never for the engineer), in id order with a cursor so none is starved, and calls
  `AskChiefEngineer` with the request id for each, round after round, as the block loop does. It decides nothing: the owner's list, a repeated
  refusal, an empty regulation, the grant check and the one immutable row (with the grant row in the same transaction) are the step's. A request has no
  deadline of its own: the permission hook answers "deny, request still waiting" before its tool's limit and the agent asks again by the request number, so
  a request is answered also after the hook left it, and an engineer that is away leaves it waiting, nobody is told (G13, G14), until it is back. A restart
  of the Control Worker loses nothing: the run of a request is continued by its key, and two Control Workers at once write one row.
- No workflow task bounds them, so their `S` is not held below the workflow task timeout. The start check of the Control
  Worker and the invariants apply that bound to `local` rows only. A call of a step spawns programs (`raf`, `claude`: the
  records probe, the environment checks, the launch), so its time follows the load of the machine; a bound set for an
  idle machine would be wrong the moment Blender, Unity or a virus scan runs, so `S` is measured under that load.
- No queue carries them and no activity task exists, so there is no `Q`. `C` follows the rule of a row without a queue:
  3 x `S`.
- The Temporal worker never registers them (`createEngineerSteps` makes them, `createControlActivities` makes the local
  activities and nothing else), so no workflow can schedule one as a local activity and break the bound by mistake.
- Each call does one bounded piece of an engineer run and is repeated by its caller with the same key; a repeat never
  starts a second run. A spawn that is slow is a slow call, never a lost answer, so nothing waits on a signal.
- No Temporal timeout bounds a call either, so `createEngineerSteps` gives each step its bound (`control/step-deadline.ts`) and a step cannot
  be made without it: a call that has not returned after its `S` is cut off and returns `waiting` with the reason `step_timeout`; the
  loop calls it again on its next pass (idempotent by the key). Calls of one task or request that keep timing out until `C` has passed
  since the first was started end the engineer's run as failed, the way an engineer's failure ends it (the run row `failed` with the
  error code `step_timeout`, the adapter told to stop, the work stays open, nobody is told, G13); the next call makes a new attempt
  with a new execution id. A call that returns, or fails by itself, ends the count. The count lives in the process: a restart begins it again.
  At most one call per key (the task, the request) is in flight: a call that was cut off at its `S` is told to stop (the step gets an
  `AbortSignal`, aborted at the deadline; the engineer run checks it between its start, status read and collection), and when it cannot
  stop it stays the key's only call. A later pass at that key starts no second call (so a hang never piles up concurrent calls that could
  each start or launch the same execution) and returns `waiting` with `step_timeout`; such a pass counts toward `C` like a timeout. When
  `C` has passed the hung call is let go, the run is ended as above and the next pass starts a fresh call.
- The engineer's run leaves its provider files (the adapter's `cleanup`) when the caller has used the decision, never when the decision is
  collected: an answer whose write fails (the database is away) is written from the same report by the next call, never from a new run.
  An answer that a database guard refuses (the task ended, the requester was suspended after the engineer was asked) is not retried: the
  request ends as a `code` refusal with the database's reason. Before the model is asked, a request whose task has ended or whose requester
  is suspended gets that refusal at once, and the rights request loop does not list the requests of an ended task. A block answer refused by its
  guard (the block moved on, another call took the step, the engineer was suspended meanwhile) leaves the block to its current state: the
  next call reads that state and, if the block is still the engineer's, uses the finished report again; it never launches a new run.
- The same rule holds for every other call a Control Worker loop waits for that has no Temporal timeout: each Temporal call of the
  outbox relay (start, Update, Signal) ends after one lease (`relay.leaseSeconds`) and its row is released with the retry delay, without
  counting toward `relay.maxAttempts` (the outcome is unknown, "Retry limit"); an order to a machine (`control/machine-orders.ts`) ends after its `C`, or, for a row without one, after `Q` and
  three attempts of `S` (R-C). The workflow of an order goes on under its stable id, so the repeat joins it.
- The interval one sample covers is one whole call of the step: the reads, the database writes and the spawns of that
  call (the first call of a run holds the start of the engineer, a middle call one status read, the last the collection and the
  answer's transaction). Samples are taken by the live runs of the measurement harness (`measure/live`) under the working load of the machine.

| Activity | Queue / where | Key | Timeouts | Class | Non-retryable | Escalation |
|---|---|---|---|---|---|---|
| `PrepareTask` | local | task id + revision | S C | infra | unknown task | BLOCKED `execution` |
| `ResolveDependencies` | local | read only | S C | infra | cycle | BLOCKED `dependency` |
| `SelectAgent` | local | task id + attempt | S C | infra | no agent allowed by profile, or a limit full (it claims the capacity it chooses in the same transaction; a retry returns the stored decision and claims once); `RunBudgetExhausted` when only the spent token or cost budget refused (the decision is stored) | stays ASSIGNED, notice; `RunBudgetExhausted`: PAUSED, one notice ("Run budgets") |
| `ReadDecision` | local | decision id | S C | infra | actor, revision or single-use check fails | outcome `refused` with a reason, task unchanged |
| `RecordDecisionOutcome` | local | decision id | S C | infra | none | none; the decision handler waits one pace and asks again (it never fails the Update on infra) |
| `PersistTaskEvent` | local | event id, expected and new projection | S C | infra | version conflict is re-read, not failed; a row that is neither the expected nor the new state is `StaleProjection` (non-retryable, nothing written) | BLOCKED `execution` |
| `NotifyUser` | local, writes a notice via API; Telegram client delivers | notice key | S C | infra | none | none (a lost notice is shown in the client) |
| `CreateChildTasks` | local | origin task + proposal id | S C | infra | depth, count, budget, scope limit | the proposal stays `open` for the owner |
| `RequestReview` | local (selects the reviewer and claims its place; settling run: `settle`) | task + round (+ settle) | S C | infra | no agent of another provider; every eligible reviewer full is the answer `wait`, not an error | BLOCKED `check_environment`; `wait`: the task waits in VERIFYING (RUNNING for a settler), one notice |
| `RecordRun` | local | execution id | S C | infra | none | none; an upsert by execution id |
| `RecordReview` | local | review id (step `review`, `answers` or `settled`) | S C | infra | the review-independence trigger refuses a same-agent or same-provider review | BLOCKED `check_environment` |
| `AskQuestionGate` | local | task + inquiry id | S C | infra | registry search unavailable: the gate fails open | none; the result picks BLOCKED `agent_question` or a return to the agent |
| `ReadBlockFacts` | local, read only | block kind + cause | S | infra | none | none; reads the data the decision needs (below), decides nothing |
| `ChooseBlockHandler` | local, pure | block kind + cause + the facts | S | infra | none | none; decides the owner notice |
| `AskChiefEngineer` | loop (no Temporal activity) | right request id | S C | infra | engineer unavailable, run lost or unusable answer: the request waits and nobody is told (G13, G14); a request whose task ended or whose requester is suspended, or an answer a database guard refuses: a `code` refusal, no model call | none; one bounded step per call, repeated by its caller with the same request id: the `right_answers` row (the code's or the engineer's) is one immutable write |
| `AnswerBlock` | loop (no Temporal activity) | task id | S C | infra | engineer unavailable, run lost or unusable answer: the block waits and nobody is told (G13) | none; one bounded step per call, repeated by a Control Worker loop over the BLOCKED tasks of the chief engineer: the `block_answers` row, the engineer's `resolve_block` decision and the notice `engineer_decision` are one transaction |
| `PrepareWorkspace` | `machine-<id>` | execution id | S Q C | workerLost | repo missing, dirty base | BLOCKED `execution` |
| `InspectWorkspace` | machine | read only | S Q | workerLost | none | BLOCKED `execution` |
| `StartAgentExecution` | machine | execution id (intent file first), `role` and `agentId` in the input | S Q C | workerLost | `invalid` | BLOCKED `execution` |
| `MonitorExecution` | machine | execution id | S Q H | workerLost | none; returns outcome, or `over_budget` with the usage when the run reaches the optional `budget` of its input ("Run budgets") | per outcome; `over_budget`: stop, PAUSED, one notice |
| `StopExecution` | machine | execution id | S Q C | workerLost | none | stays CANCELLING, notice |
| `CollectResults` | machine | execution id | S Q C | workerLost | returns the typed run outcome (contract 2); a report schema invalid becomes a `schemaFinding`, not an error | per outcome, see Run outcome |
| `UploadResults` | machine, via API | execution id + file hash | S Q C | infra; `ValidationError` (a file over `artifacts.maxBytes`, the server's 413) | none | BLOCKED `execution`; files stay on the machine |
| `RunAutomatedChecks` | machine (also H when a check is long) | execution id + check id | S Q H | workerLost | tool missing becomes `not_run` | repair run (D26), then BLOCKED `check_environment` |
| `PublishArtifacts` | machine (credentials stay with the worker) | branch + target, checked first | S Q C | workerLost for a transient cause (gate refusal, Git failure, unreachable server); external (`PublishFailed`) for a refusal of the remote or of `gh` | `invalid` | BLOCKED `execution` |
| `CheckBaseMerge` | machine (credentials stay with the worker) | none (not remembered: the target moves, the answer is for the tip it names) | S Q C | workerLost for a transient cause (a remote that cannot be read, a target branch it does not have); `conflict` is an answer, not an error | `invalid` (no worktree holds the branch) | BLOCKED `execution` |
| `CleanupWorkspace` | machine | worktree path | S Q | workerLost | unpublished changes | stays, notice |
| `SweepExecutionFolders` | machine | none (not remembered) | S Q | workerLost | none: a folder it cannot remove is answered `kept` | asked again at the next sweep |
| `RunGpuJob` (input: job key, execution id, preset id, whitelisted `params` of scalars, `count`, `maxSeconds`; output: `succeeded`, `failed` or `died`, the `outputs` with name, sha256, size, mime, width, height and seed, and the usage in `gpuSeconds` and `waitSeconds`; a `failed` or `died` answer carries `reason`, the machine's words for the owner) | `machine-<id>-gpu`, one slot | job key in the generator's queue; each prompt's id is derived from the execution id, so a repeat looks the prompt up before it sends anything | S Q H | workerLost; `resource` for a generator out of GPU memory | `invalid` (a parameter outside the preset's whitelist, an unknown preset) | BLOCKED `execution` |
| `ReconcileMachine` | machine, at worker start before polling | none, read mostly | S | infra | none | machine not registered |
| `LoadSettings` | local | read only | S | infra | none | none |
| `RecordPersonnelFact` | local; phase 5 | event key | S C | infra | none | none; a lost write is repeated by its key. Written by the server from a recorded run, check or review, never from an agent's report |
| `RunAssessment` | local; phase 8 | agent + period | S C | infra | below the minimum facts (result "not enough data") | none; the result is stored, a repeat returns it |
| `ApplyMeasureTerm` | local; phase 8 | measure id + term end | S C | infra | none | none; lifts a limit whose term ended, audited |
| `ObservePhysicalState` | local, reads the robot's confirmed state through the API; D34, when robotics starts | robot id + request id | S C | infra | none | read only; the state it returns is the confirmed state (also whether the robot confirmed the end of its last lease), never a request |
| `IssuePhysicalCommand` | local, through the API to the robot gateway; D34 | `command_id` (the runtime deduplicates by it) | S | physical | stale or ended lease, configuration or qualification; a lease that is not the active one; a gate-3 reference that is not exactly one of qualification and admission | no retry: an unknown outcome is BLOCKED `physical_unknown` and ends the lease in the same transaction, recalling the commands not yet fetched; the next action is formed after `ObservePhysicalState`, under a new lease issued only as Table 1 of robotics.md allows (`lease_ending` otherwise), and gets a new `command_id` |
| `RecordPrecedent` | local; writes through `RegistryService` | task id + run id + case (settled dispute, resolved block, answered question) | S C | infra | none | none; a lost write is repeated by its key. Writes only an agent `precedent` or a `draft`, never an active owner record |

Heartbeat details of `MonitorExecution` and `RunGpuJob` are the log offset and the execution id (`RunGpuJob` adds the generator's own
`promptId` of the job it watches), so a retry attaches. The
SDK throttles heartbeats to the smaller of 0.8 x heartbeat timeout and 60 s; `act.*.H` is set above that. Cancellation of
an activity reaches it only on a heartbeat, so the workflow never relies on it for stopping an agent: it calls
`StopExecution`, which acts on the runner directly.

## Operations (spec 5.3)

All operations are Updates delivered by the outbox relay; the Update id is the decision id (one decision has exactly one `deliver_decision` outbox row, 1:1 by `decision_id`). Ids are `approve`, `reject`,
`request_changes`, `cancel`, `pause`, `resume`, `revise_requirements`, `add_feedback`, `change_priority`,
`resolve_block`, `force_close`, `allow_agent`. They are exactly the decision kinds of `task_decisions` (database.md) except `physical_decision` (D34): the chief
engineer's routine physical decision is applied at insert on the standing or physical task, is never an Update and has
no outbox row or handler.
Signals exist only for wake-ups carrying no decision: `wake` (dependency ended, capacity freed, machine back, agent, policy or repository changed; every cause and the writer of its row are in "Wake-ups" below).

**Rule of recording.** A mutation is recorded, never applied, until the workflow answers. Every press is recorded,
refused ones included; the outcome is `applied` or `refused` with a reason code written by `RecordDecisionOutcome`. A
refusal changes no task state and is shown to the owner.

Order of checks: (1) the **validator**, deterministic, sees only the Update and workflow memory, and checks form only:
the operation id is known, the payload has the fields of its kind, the Update id is not in `handled`. It cannot run
activities and does not look at state or revision. (2) The **handler** takes a mutex so one decision applies at a time,
calls `ReadDecision` (the actor is an owner or a relay press that maps to an owner, or for `resolve_block` the chief
engineer's run when the block's handler is the chief engineer; the revision is the current one for kinds that carry it;
the decision is not already resolved; `ReadDecision` first looks for the decision's own event `decision:<id>`: when a
crashed first run already committed the effect, it returns `applied` with the stored `from` and `to` and does not check the
row-level rules again, since they would run against the state the effect itself changed (D28: a repeat returns the stored
result); the workflow then repeats the idempotent write and the outcome as `applied` and rebuilds its memory from the
cell. A stored result the memory cannot reproduce, a cell that refuses it or another target status, fails the Update
with the non-retryable `DecisionReplayDiverged` and records nothing), then looks up the cell of the matrix, applies the effect,
calls `PersistTaskEvent` and then `RecordDecisionOutcome`. A repeated id returns the stored outcome and has no effect.
A refusal inside the handler returns the refusal code to the relay (no exception, no workflow failure), so Update
failures mean only faults.

**Memory and row never disagree.** The Update's result is stored by its id, so a failure of the Update would be
returned again on every redelivery, and the relay would end the outbox row `failed` while the task row had already moved.
Therefore the handler (1) advances workflow memory (the state and `handled[decisionId]`) in the same step that follows
the committed `PersistTaskEvent`, before `RecordDecisionOutcome`; (2) wraps `ReadDecision`, `PersistTaskEvent` and
`RecordDecisionOutcome` in the same wait as the lifecycle commit: an infra failure after the activity's own retries
waits (the backoff above, from one `infraPace`) and asks again, never failing the Update, and the handler keeps its mutex while it waits;
(3) hands the write the baseline it decided against (`expect`, see database.md), so a retry that finds a newer row gets
`StaleProjection`, which is not infra and is not retried (the relay resolves such a decision as refused, below). A replayed decision returns its stored outcome from `handled`
and its result from the first commit. The change is behind the patch `decision-durable-outcome` (below): a history
recorded before it replays the old handler, in which the memory followed the outcome write.

Refusal codes: `not_allowed_in_state`, `revision_stale`, `actor_not_allowed`, `already_resolved`, `block_kind_mismatch`,
`block_handled`, `task_closed`, `invalid_payload`, `stale_projection`, `dedupe_conflict`. The last two are written by the relay
when its delivery of a decision fails with a data conflict (`StaleProjection` or `DedupeKeyConflict`): a repeat would meet the
same rows, so the row is resolved at once as `refused` with a `decision_refused` notice, burns no `relay.maxAttempts`
attempt, and does not end `failed`, so it does not hold back the task's later rows. `invalid_payload` is a `change_priority` whose `priority` is not a finite
number or an `allow_agent` whose `agent_id` is not a non-empty string; the validator sees only the decision id, so the
handler finds it after `ReadDecision`, as the last check, after the state, block kind and revision checks. The first four, `block_kind_mismatch` and `block_handled` (a `resolve_block` of the
chief engineer after the owner took the block, or after `call_owner` made the owner the handler; the loser of the race
by row version) come from the handler; an engineer's choice that raises a cost or does a dangerous operation is refused
`owner_only` by the API before any outbox row exists (HTTP 422, not a workflow refusal). `task_closed` is written by the relay when
the workflow is already closed or the task is final in PostgreSQL (the relay marks the outbox row and calls
`RecordDecisionOutcome` through the API path, not a workflow).

Rules that hold in the whole matrix:
- **L (live run).** A run is alive when `executionId` is set or a `sideRuns` entry exists (a review or settling run) and
  the machine has not confirmed its end. Cancel goes to
  CANCELLING while a run is alive, else to CANCELLED. Pause is a flag while a run is alive, else it moves at once.
- **Cancel from CANCELLING.** A note: the task is already ending. `force_close` is open only here (D21): CANCELLED with
  `endUnconfirmed` set; on reconnect the worker stops such a run before anything else (`ReconcileMachine`).
- **PAUSED (D22).** Only `resume`, `cancel`, `add_feedback`, `revise_requirements` apply. Everything else is refused
  `not_allowed_in_state` and tells the owner to resume first.
- **Second press (D23).** `cancel`, `reject`, `force_close` and the owner's part of publications need a second press in the same channel. The
  API holds the first press as a `confirmations` row and records the decision on the second; the workflow sees only
  completed decisions.

Legend: `R` refused (`not_allowed_in_state`); `closed` refused `task_closed`; `note` recorded, no move; `->X` moves to
X; `flag` sets a flag, no move; `stop` stops a live run first (rule L). `*` see below the table.

| State | approve | reject | request_changes | cancel | pause | resume | revise_requirements | add_feedback | change_priority | resolve_block | force_close | allow_agent |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| CREATED | R | R | R | ->CANCELLED | ->PAUSED | R | ->PLANNING | note | applies | R | R | R |
| PLANNING | R | R | R | L | P | clears flag, else R | stop, ->PLANNING | note | applies | R | R | R |
| READY | R | R | R | ->CANCELLED | ->PAUSED | R | note, taken at start | note | applies | R | R | R |
| WAITING_DEPENDENCIES | R | R | R | ->CANCELLED | ->PAUSED | R | note, taken at start | note | applies | R | R | R |
| ASSIGNED | R | R | R | L | P | clears flag, else R | note, taken at start | note | applies | R | R | allows the agent, re-runs `SelectAgent` |
| RUNNING | R | R | R | ->CANCELLING | flag | clears flag, else R | stop, then ->ASSIGNED | note | note, next attempt | R | R | R |
| VERIFYING | R | R | R | L | P | clears flag, else R | stop, ->REWORK_REQUIRED | note | note | R | R | R |
| AWAITING_APPROVAL | ->ACCEPTED (after the base check, "The base moved") | ->REJECTED | ->REWORK_REQUIRED | ->CANCELLED | ->PAUSED | R | ->REWORK_REQUIRED | note | note | R | R | R |
| REWORK_REQUIRED | R | R | R | ->CANCELLED | ->PAUSED | R | note, taken by the next attempt | note | note | R | R | R |
| BLOCKED | R | R | R | L | ->PAUSED, kind kept | R | * | note | note | the exit of its kind | R | R |
| PAUSED | R | R | R | L | R | ->`resumeTo`, or the held move | note, `resume` goes to PLANNING * | note | R | R | R | R |
| CANCELLING | R | R | R | note, already ending | R | R | R | R | R | R | ->CANCELLED, `endUnconfirmed` | R |
| ACCEPTED, REJECTED, CANCELLED, FAILED | closed | closed | closed | closed | closed | closed | closed | closed | closed | closed | closed | closed |

`P` is rule L for pause: `flag` when a run is alive, else `->PAUSED`. `L` in a cancel cell is rule L for cancel.

`*` Revise in BLOCKED goes to PLANNING and clears the block, except in kind `execution` with an unsettled run
(inspection found nothing): the revision is stored, the task stays BLOCKED, and the owner's next `resolve_block` goes to
PLANNING instead of ASSIGNED (call: a new run must never start beside a run that may be alive). `resolve_block` of kind
`execution` is the handler's word that the old run ended (the chief engineer's, or the owner's after `call_owner`). The
same holds in PAUSED entered from such a BLOCKED: cancel follows
rule L, and `resume` returns to BLOCKED with the revision stored. The same holds for the physical kinds `safe_stop`,
`physical_unknown` and `quarantine` (D34): a revise is stored and the task stays BLOCKED, because the platform is not
confirmed safe; the `resolve_block` of such a kind goes to PLANNING instead of ASSIGNED when a revision is stored, and in
every case only after the platform's state is confirmed by the robot. **No retry of a physical operation:** `retry` is
not a choice of any physical kind, and the activity class `physical` never repeats; after a stop, a restart or an unknown
outcome the next step is `ObservePhysicalState`, then a new action with a new `command_id` under a new lease (issued
only as robotics.md Table 1 allows, else `lease_ending`) and a new check
of the qualification or admission. An unknown outcome, a safe stop, a stop request and a change of agent each end the
lease and recall its unfetched commands in one transaction, before any later step. `approve`, `reject`,
`request_changes` and `resolve_block` carry the revision the deciding actor saw; `revise_requirements` carries the revision it
builds on; a stale one is refused `revision_stale`. In ASSIGNED, if `StartAgentExecution` is already scheduled the intent
may exist: pause is a `flag`, cancel is CANCELLING, and a started run takes the RUNNING cell. RUNNING with `stopping` set
(a revision stop) shows RUNNING until the machine confirms the end, and then `stopping` clears. A `flag` is applied when
the run ends, before the next move: `pauseRequested` makes the workflow go to PAUSED with `resumeTo` set to the move it
held back. `change_priority` "applies" in states before RUNNING and is `note` after: it affects only work that has not
started.

### Every state has an exit

| State | Forward exit (no owner) | Owner exit | Closing exit |
|---|---|---|---|
| CREATED | PLANNING | pause, revise | cancel |
| PLANNING | READY, BLOCKED `scope`, FAILED | pause, revise | cancel |
| READY | WAITING_DEPENDENCIES, ASSIGNED | pause, revise (stored) | cancel |
| WAITING_DEPENDENCIES | ASSIGNED, BLOCKED `dependency` | pause, revise (stored) | cancel |
| ASSIGNED | RUNNING, BLOCKED (the run could not be prepared), FAILED (a non-retryable preparation error) | `allow_agent`, pause, revise (stored) | cancel |
| RUNNING | VERIFYING, ASSIGNED (died), BLOCKED, FAILED | pause (held), revise | cancel (CANCELLING) |
| VERIFYING | AWAITING_APPROVAL, REWORK_REQUIRED, BLOCKED, FAILED | pause (held), revise | cancel |
| AWAITING_APPROVAL | BLOCKED (only the base check of an approval, "The base moved"); otherwise waits for the owner | approve, reject, request_changes, revise, pause | cancel |
| REWORK_REQUIRED | ASSIGNED | pause, revise | cancel |
| BLOCKED | `resolve_block` by the chief engineer when `blockHandler = chief_engineer`; otherwise waits for the owner (`quarantine`: the owner; `physical_unknown`: the chief engineer) | `resolve_block`, revise, pause | cancel |
| PAUSED | none; waits for the owner | resume, revise | cancel |
| CANCELLING | CANCELLED when the machine confirms | `force_close` | none needed |

A test walks this table and the matrix (testing.md): no cell is empty, every non-final state reaches a final state by at
least one path that needs no unavailable actor, and a state that waits for the owner has an owner operation to leave it.
AWAITING_APPROVAL and PAUSED wait for the owner by design; BLOCKED waits for its handler, the chief engineer first and
the owner when `blockHandler = owner`, and the owner can always resolve it; the owner's cancel is always possible, so
none is a dead end. CANCELLING waits for the machine and has `force_close` for a machine that never returns.

## Wake-ups

A task that waits has no timer and no poll: WAITING_DEPENDENCIES, ASSIGNED or PLANNING after `NoEligibleAgent`, and VERIFYING or RUNNING
while a reviewer's or a settler's place is full ("Reviewer (D20)"), end only on the
Signal `wake` (or a decision Update). The Signal is the outbox kind `wake`, and **the database writes the row, not the code that makes
the change**: a trigger on every write that can free a wait inserts a `wake` row for the waiting tasks it can free, in the same
transaction as the change (migration 0024; database.md "Wake rows"). A caller cannot make such a change and forget the wake, a change
that is rolled back leaves no row, and the row survives a crash of the relay or of Temporal like any outbox row. The relay delivers it
with the Signal; the workflow re-reads PostgreSQL (`ResolveDependencies`, a new `SelectAgent` under a new attempt number), so a wake is
idempotent: a repeat, or a wake of a task that is not waiting (any other state, or a workflow that is closed or not started: `done`
at once), changes nothing.

| Cause (a write of) | Wakes |
|---|---|
| a task reaches ACCEPTED, REJECTED, CANCELLED or FAILED; a dependency edge gets `removed_at` | its dependents in READY or WAITING_DEPENDENCIES (the dependents of that task, no others) |
| a capacity claim is released while no run of its task has taken it over (database.md "Capacity claims": the task left PLANNING, ASSIGNED, RUNNING or VERIFYING or was deleted, or its next decision replaced the claim; a claim a run took over frees nothing, the run's end does) | the tasks in ASSIGNED or PLANNING of the claim's project, other than its own task; of every project when the claim was on an agent or machine with a `concurrency_limit` or on a machine-exclusive adapter (those limits are counted over all projects) |
| a run is recorded as ended (`finished`, `failed`, `died`, `cancelled`; a move to `unclear` is not an end and wakes nobody, the later end does), or is recorded as ended when it is inserted (database.md "Occupancy": a live run is load in every scope, whatever its task's status) | the tasks in ASSIGNED or PLANNING of the run's project, other than its own task; of every project when the run's agent or machine has a `concurrency_limit` or the run is of a machine-exclusive adapter |
| a machine is added online, comes back online, or changes capabilities, platform or limit while online | the same, every project |
| an enabled agent is added, enabled or restored, or changes adapter, provider, capabilities or limit; its gate is lifted or its reset time moves earlier | the same, every project |
| a new `execution_policies` row | the same, of its project (every project for the global policy) |
| a project gets its `repository_url` | the same, of that project |

Every row above says "the tasks in ASSIGNED or PLANNING" and, with them, **the tasks that wait for a reviewer's place**: a task in
VERIFYING (a review) or RUNNING (a settling run) that has a row in `capacity_waits` (database.md "Capacity claims"), which
`RequestReview` writes when no eligible reviewer fits. The row is written in a transaction of its own and the check is made once more
after it commits, so a release that commits between the first check and the park finds the row and wakes the task (the same guarantee
as "A wake during the check"). The claim that ends the wait deletes the row, and any change of the task's status does too, so no row
outlives the wait.

Not causes: a gate that is set or moves later, a machine or an agent that goes away, and a change that does not move a column the router
reads make the choice no wider and write nothing; a routing rule only ranks the agents that already passed the filters; an
`allow_agent` decision reaches the workflow as its Update. The time-based cause, a gate that has run out, has no write of its own, so the
gate sweep lifts it (above) and the lifting is the write. A task that is about to park is covered too: it is in ASSIGNED or PLANNING
(or READY) in PostgreSQL before it reads, so a cause committed after its read finds it and the Signal reaches it in a later workflow
task than the one that parked it.

**A wake during the check is never lost.** The check of a wait is an activity that reads PostgreSQL and answers "wait"; a cause can
commit after its read and its Signal reach the workflow before the answer does (the Signal is delivered in a workflow task, and a
local activity that outlives most of the task timeout is run across tasks, so a Signal can come while it still runs). The answer is
then stale, and the wake is the only thing that says so. Two rules keep it: the handler of `wake` counts every Signal whatever the
state of the workflow (it never looks at the status, so a wake before the park or in a state that does not wait is still counted), and
a wait compares the count to the value taken **before** its check began. In the driver loop that value is `nudges`, read before each
step (a wake that arrives during `ResolveDependencies`, or any step, makes the park return at once and the step run again). The
no-agent waits (ASSIGNED, PLANNING) keep their own count, `wakes` at the moment the check began, taken before `SelectAgent` is called
(not after it answers; patch `wake-before-check`): a wake that arrived during the call is already counted when the answer says
"wait", so the task selects again under a new attempt number with no second wake. The relay never decides that a task "is not
waiting": it sends the Signal to the workflow that exists and closes the row `done` only after the send, or when the workflow is
closed or not started (a workflow not started reads PostgreSQL at its first check, so the cause is in that read). The test is
`tests/task-lost-wake.test.ts` (the check held by the test, the Signal delivered while it runs). Waits that end on a decision Update
(AWAITING_APPROVAL, BLOCKED, PAUSED) have the same shape and the same guarantee: the Update handler raises `nudges` after it changed the state.

One row per task and transaction: the row's id is derived from the transaction id and the task, so several causes of one transaction
(or a repeat of one) write one row. A row that is behind an older pending row of the same task waits for it ("Delivery order").
The cost of a wake is one selection of the task, bounded by the number of waiting tasks of the scope; tasks parked for a reason the cause
does not touch (no online machine, say) look again, fail the same way and park again without a second notice (the notice key is stable).

## Delivery order

The relay ([modules.md](modules.md), `control/outbox-relay.ts`) leases rows with `for update skip locked` on the database
clock and delivers at least once; the repeat is harmless because Temporal and `handled` deduplicate by the decision id.
Three rules sit on top of that, and the settings they use are chosen, not measured (no measurement run exists; they are
`settings` rows with defaults in code, read at relay start).

**Per-task order.** A row with a `task_id` is claimable only when no older row of the same task (lower `seq`) is `pending`
(leased or waiting for its retry time) or `failed`. The rule is in the claim query itself, so two relays on one database
cannot deliver two rows of one task out of order, and one claim takes one row per task. A `sent` or `done` older row does
not block: `sent` already reached Temporal, and what follows it is ordered by the workflow's own mutex. Rows without a
task id are not ordered.

**Retry limit.** A failed delivery releases the row with a delay and counts the claim in `attempts`. The delay is
`min(relay.retryMaxSeconds, relay.retrySeconds x 2^(attempts - 1))`: 30 s, 60 s, 120 s, 240 s, 480 s, then 600 s. When
`attempts` reaches `relay.maxAttempts` (8, about 35 minutes of trying) the row goes to `failed` and the relay raises one
notification `retry_limit_exceeded` for it (dedup key `outbox-failed:<outbox id>`, the row's `task_id`), so the owner sees
a stuck delivery once, not on every round; if the notice cannot be written the row is released instead, never failed
unseen. A row that no retry can fix (an unknown kind, a missing task or decision, a `deliver_decision` row without them) takes the same road at once, on its first claim. `failed` is not
retried by the relay, and it blocks the later rows of its task, because delivering them past a lost one would break the
order. The owner acts through administration: closes the row (`done`) when its effect is not needed, or puts it back to
`pending` to try again (one open notice per row, so a second failure does not raise another until the first is resolved).
Defaults: `relay.leaseSeconds` 60, `relay.retrySeconds` 30, `relay.maxAttempts` 8, `relay.retryMaxSeconds` 600.
A lease that expired (a relay that died) is taken over by the next claim and counts as an attempt as well.

**Unknown outcome is never counted.** A decision must never be lost to transport trouble, so a delivery whose outcome is unknown
is transient: a deadline expiry (`StepTimeoutError`, one lease per Temporal call, `C` or `Q + 3 x S` per machine order), a gRPC
code that means no answer (unavailable, deadline exceeded, cancelled, unknown, aborted, resource exhausted, internal), a
refused or broken socket or database connection, or a Temporal timeout of a machine's activity (`control/transient-failure.ts`,
the `cause` chain is looked through). Such a row is released with the same backoff, which grows with the consecutive transient
failures of the row (kept in the relay's memory; a restart begins it at the base delay) up to `relay.retryMaxSeconds`, and its
claim is given back (`release` with `refundAttempt`), so no outage of any length ends it `failed` or raises `retry_limit_exceeded`.
Only a definite answer of the receiver counts: a verdict of the relay, a failed or missing workflow, a refused Update, a handler
that is not configured. A retried decision after an unknown outcome is applied once: the Update id is the decision id (Temporal
dedupes it and the workflow's `handled` set returns the stored outcome). The looks of the sent sweep below are not deliveries and
keep their own count.

**A transient streak is never silent.** Never counting has a cost: a failure that is deterministic but reads as "no answer" (a
server error code such as unknown or internal, which is in the list above on purpose) or a machine that is gone for good would be
retried for ever and nobody would know. So the relay keeps the unbroken streak of transient failures of each row (in its memory, like the
backoff) and, when it reaches `3 x relay.maxAttempts` (three times the tries a counted failure gets: 24 with the defaults, about
3.7 hours of backoff; chosen, derived from the setting so a changed limit moves it), raises one notification `retry_limit_exceeded`
for the row (dedup key `outbox-transient:<outbox id>`, the row's `task_id`, one per row however long it goes on). The row stays
`pending` and the retries continue: an owner decision is still never failed by transport trouble. For an order to a machine
(`stop_run`, `cleanup`) whose machine is gone, that is, every worker that holds the run or the worktrees of the task is `offline`
(the liveness schedule's mark after `liveness.silenceSeconds`) or `disabled`, the row ends at the same limit the way the spec
leaves an unreachable machine ("Orders of the outbox" below, D21): it becomes `sent`, open. A stop is carried out by that machine's
heartbeat when it is back, a cleanup stays for the owner, and the sent sweep tells the owner once when its own limit is reached.
A machine that cannot be read, or an order with none on record, is never taken for gone. A restart of the Control Worker begins the
streak again (the notice then comes later, never earlier).

**The relay loop is never silent.** The relay does not start on an invalid `relay.*` setting (not a positive integer):
`run` reads the settings first and throws `Outbox relay does not start: ...`, the same rule as the Control Worker start check.
A round that fails after the start (the database is unreachable, a setting was changed to an invalid value) is logged once
per distinct message with its error, the loop waits and tries again, and one line says when delivery is back. No owner
notice is raised for it: a notice needs a task or a database, and the first is absent and the second may be the very thing
that is down; the log line is the signal.

**Sent and done.** Every outbox kind declares how it is completed (`OUTBOX_COMPLETION` in the relay; a test compares the
declaration with the `outbox_kind` check, so a new kind cannot be added without choosing). `local`: the effect has happened
when the handler returns, and the row ends `done` (`wake`, a Signal; `notify`, a notice). `remote`: the result is on another
machine or in a workflow, so the handler returning only means "sent"; the row ends `sent` and is closed only by a terminal
answer recorded in PostgreSQL, never by "my handler returned" (`start_workflow`, `deliver_decision`, `stop_run`, `cleanup`).
`sent` is not final for these: the index of database.md (`next_attempt_at where state in ('pending','sent')`) keeps `sent`
rows in the relay's working set, the cleanup rule keeps only `done` rows, and the relay "re-reads an unresolved decision"
(`RecordDecisionOutcome`, above). A sweep closes a `sent` row to `done` when PostgreSQL shows the answer: for
`start_workflow` the task is no longer `CREATED`, has a `workflow_run_id`, or is gone; for `deliver_decision` the decision is
`applied` or `refused`, or is gone; for `stop_run` the audit row `worker.stop_run` of the order exists (written by the worker's
confirmation, the activity's answer, or the bypass of a run on the control host's own machine); for `cleanup` no worktree of
the task is left without the machine's answer, that is, every one is `cleaned` or `kept` (`kept` is the answer of that order). An unconfirmed `sent` row is looked at again after a delay that grows
like the retry delay above (`next_attempt_at`), never delivered again by the sweep. Each unconfirmed look counts in
`attempts`, like a claim does, so the look has the same limit: when `attempts` reaches `relay.maxAttempts` the row goes to
`failed` (`last_error` "effect not visible after N attempts") and the relay raises one `retry_limit_exceeded` notification
for it (the same dedup key `outbox-failed:<outbox id>`). If the notice cannot be written the row stays `sent` and is
looked at again, never failed unseen. A `failed` row blocks the later rows of its task as above. A `failed` `stop_run` is still
handed out by the worker's heartbeat until it is confirmed (the owner was told; only the confirmation ends a stop).

### Orders of the outbox

Two outbox kinds are carried out by a machine activity, not by a workflow of a task: `stop_run` (`StopExecution`) and `cleanup`
(`CleanupWorkspace`). The relay is a client and cannot schedule an activity itself, so its effect starts
`MachineOrderWorkflow` on the queue `control`; the workflow runs the one activity on the queue `machine-<id>` of the machine
that holds the run or the worktree, with the timeouts `act.<Name>.*`. The workflow id is stable per order (`stop-order-<outbox id>`,
`cleanup-order-<outbox id>-<workspace id>`), with `USE_EXISTING` and `ALLOW_DUPLICATE_FAILED_ONLY`: a repeated delivery of the
same row joins the running workflow or reads the finished one, and only a failed workflow is started again, so one order is
one activity run. A `StopExecution` that returns "not confirmed" fails the workflow for that reason.

- `stop_run` reaches the machine two ways, either one enough (database.md, Where a right can live). The effect starts the
  workflow at once and, in the same loop, waits for the order's confirmation row `worker.stop_run`. The activity kills the
  run's process tree by its identity and verifies the end (the same `stopRun` as the stop orders of the heartbeat), and the
  control component writes the confirmation row from its answer. The second way is the worker's heartbeat: the answer lists the
  open orders, the worker carries them out and returns the confirmed ones. Both end in the one audit row (written under a lock
  per order, so a simultaneous confirmation writes nothing twice), and the worker serializes the kills of one execution, so an
  order delivered by both ways is one kill and one confirmation. The reaction itself never waits for Temporal: its transaction
  commits first, the effect only starts the workflow without waiting for it, and a Temporal failure (down, no queue, no answer)
  is logged and leaves the heartbeat way. A worker that has answered nothing within `stop.orderSeconds` of the order is
  bypassed through the runner's stop-request file only when its run is on the control host's own machine (the machine id of the
  run's worker equals the `machineId` of the host's `worker.json`); the effect then writes the confirmation row itself (path
  `bypass`). A run on any other machine is never bypassed: the order stays `sent` (open), the machine's heartbeat hands it out
  when it is back, also after a restart of the control component and after the retry limit, and the row closes when the
  confirmation row appears.
- `cleanup` carries the task id. The effect reads the worktrees of the task from `workspaces` (rows not
  yet `cleaned`, with the machine of their worker), runs `CleanupWorkspace` for each, and marks the row `cleaned` or, when the
  worker keeps a worktree with unpublished changes, `kept`; the order ends `sent` and the sweep closes it when every
  worktree carries an answer. The worker remembers only `removed` (contract `remember`): a `kept` answer is true for now, so a
  later order, after the publish, asks the worktree again and can remove it. A machine that does not answer (a timeout) leaves the order's outcome unknown, so the relay
  tries again with its backoff and never counts it; an order that the machine answers with a failure counts and ends with the one notice at `relay.maxAttempts`. The contract of the activity has no force
  flag and refuses an unknown field, so nothing can make it remove a worktree with unpublished changes (owner decision, 1 Dec).
  Logs, artifacts and execution folders are not removed by this order; the retention sweep of the Control Worker removes them
  (database.md "Retention").
- The retention sweep is no outbox row but uses the same transport: for each machine that holds candidate execution folders it
  starts `MachineOrderWorkflow` (id `retention-order-<worker id>-<round>-<chunk>`, one round per sweep, at most 200 executions
  per order) that runs `SweepExecutionFolders` on `machine-<id>` (database.md "Retention"). The activity is not remembered:
  it reads the exit records again on every call and a removed folder answers `absent`.

## Continue-As-New

Triggered when `continueAsNewSuggested` is true or `history.maxEvents` is passed, only at a quiet point: no activity in
flight and `allHandlersFinished()`. A long `MonitorExecution` does not force it (heartbeats add no events). The waits that cannot roll over use the same pressure test to stretch their pause ("An exhausted activity never ends the workflow", unbounded outage). It carries:
task id, status and flags (`pauseRequested`, `stopping`, `endUnconfirmed`, `resumeTo`, `blockKind`, `blockHandler`, `blockReason`),
`revision`, `attempt`, `rework`, `autoFix`, current `executionId` and machine, worktree reference, `allowedAgents`,
`handled` (decision ids and outcomes), dependency and child ids, the settings snapshot, `regulationVersionId`, budget used, the contract
version. The Update dedupe of Temporal does not cross a roll-over; `handled` and the unique key in PostgreSQL do.

## Failure scenarios (spec 8), step by step

**A. Local Rig closed.** (1) Server keeps `TaskWorkflow`; machine activities wait on `machine-<id>`. (2) A running
`MonitorExecution` fails by heartbeat timeout (`workerLost`); a not yet started one waits until `act.*.Q`. (3) The agent
lives on under `raf exec` or the Codex supervisor and stops by its runner time limit. (4) On return the worker runs
`ReconcileMachine` first (executions folder, process identity, worktrees, open cancels and force-closes from the API),
then polls. (5) The retried `StartAgentExecution` finds its intent and applies the architecture's lookup table (collect,
attach, new attempt, start, inspection, then BLOCKED); Q expiry with the machine silent goes to BLOCKED `execution`.

**B. Windows restart.** (1) Autostart (if enabled) starts the worker; without it the situation is A. (2) The worker
registers again with platform, contract version, tool paths. (3) `ReconcileMachine` checks leftover processes by pid and
creation time, worktrees by Git state, no cleanup. (4) Activities that retry hit the lookup table, so a run that
survived is attached and never started twice. (5) A run that did not survive and left a started marker is `died`.

**C. Temporal Server down.** (1) State is in persistence; workers and the relay get connection errors and back off. (2)
Decisions wait in the outbox. (3) Agents continue; their results stay in the execution folder. (4) After recovery
workflows resume; activity timers fire as recorded, so a completed attempt with its result already stored is
collected by the lookup, not repeated. External effects retry only after the target check (`external`). (5) Not every
workflow moves at the unfreeze. An activity that was running when the persistence stopped can finish while the server
cannot record it: the worker's report of the result is retried for a limited time and then dropped, and the server keeps
the activity as running (its history ends at `ActivityTaskScheduled`, the start event is written only with the result).
Such an activity ends by its own timeout, the earliest of: `S` after its start, `C` after its schedule, `H` after its last
accepted heartbeat. That timeout is recorded as a normal activity timeout, and the usual path follows (the retry of an
`infra` failure up to `retry.infra.maxAttempts`, then BLOCKED `execution`). The task queue, the pollers and the shards
are healthy the whole time, so nothing else wakes the workflow, and the code adds no timer of its own: `S`, `C` and `H`
are the mechanism. So the time to recover after a persistence outage is the outage plus the longest `S` (or `C`, or `H`)
of an activity in flight, never the outage alone; a test that freezes persistence waits for that bound, derived from the
`act.*` values it set, not for a fixed number of seconds. Evidence (stack of the failure-scenario test, freeze of 200 s
started right after `ActivityTaskScheduled`, `S` = `C` = 600 s): no event for 600 s, then `ActivityTaskTimedOut` at 605 s
after the start, the retry at once, the workflow finished.

**D. PostgreSQL down.** (1) API refuses mutations, nothing is confirmed. (2) Server steps fail as `infra` and retry;
`PersistTaskEvent` is idempotent by event id; a step whose retries ran out does not end the workflow: it waits one pace and
tries again, and the task is BLOCKED `execution` as soon as the database answers ("An exhausted activity never ends the
workflow"); a decision handler waits the same way, so the Update does not fail and no stored failure outlives the outage.
A lifecycle commit whose expected baseline no longer matches the row (`StaleProjection`) is not infra: it writes
nothing, parks the driver and asks the step again at the backoff above, and the row is never overwritten; the owner gets
one `infrastructure_unavailable` notice after the ramp, because the BLOCKED commit is refused for the same reason. (3) After recovery the relay re-sends outbox rows in `pending` (and closes `sent` rows once their effect is visible,
"Delivery order"); a row already applied is recognised by `handled` (or by the unique key), so no decision is lost or doubled. (4) The projection
is rebuilt from the workflow's own events if a row version lags: the workflow is the writer.

**E. Agent dies while changing code.** (1) `MonitorExecution` returns `died` or `unclear` from the lookup table. (2)
`InspectWorkspace` records Git state and file changes (see the adapters document for the two files of Rig's temp hook).
(3) `died`: new attempt in the same worktree, session resumed where the adapter allows, results of the earlier attempt
kept, within `attempt.max` and budget (D16). (4) `unclear`: never a second run; a read-only inspection of processes,
folder and Git; if it settles the state the matching row applies, else BLOCKED `execution` and the chief engineer
chooses `retry` or cancel (or `call_owner`).

**F. Network isolation.** (1) The worker starts nothing new without a connection; no decision needing the server is taken
locally. (2) Running processes end by their runner time limit or finish. (3) On reconnect `ReconcileMachine` uploads
what the folder holds and reports it; the workflow decides from the outcome. (4) Conflicts: an execution the server
considers cancelled or superseded (`stopping`, revision changed, new attempt, force-closed) is stopped before anything
else; a result for a stale revision is stored but marked `stale` and never advances the task.

**G. Duplicated events.** (1) Repeated Update id: server dedupe inside the run, `handled` across roll-overs, unique key
in PostgreSQL before. (2) Repeated Signal `wake`: harmless, it only re-reads. (3) Repeated activity: key per activity
(table above). (4) `PublishArtifacts`: first checks the remote branch and pull request by key, creates only if absent,
and stores the URL; the stored answer is for the head commit of the branch it was made at (the worker adds the head to the
key), so a re-publish after new commits pushes them instead of returning the old answer. (5) A duplicate `StartAgentExecution` finds the intent and never starts a second agent. (6) A
repeated hub press id is refused by the API's unique key before any outbox row exists.

## Limits of child tasks (D19, spec 9.1, 17)

Checked in `CreateChildTasks` inside one PostgreSQL transaction, not in workflow code: `child.maxDepth`,
`child.maxPerParent`, the parent's budget rolled up over its descendants, `rework.maxRounds`, `autoFix.max`,
`attempt.max`. Each child row has `origin_type`, `origin_task_id`, `origin_run_id`, `depth` (database.md). A proposal of
kind `decomposition` whose `covers` ids all exist in the parent's acceptance criteria and that is inside the limits
becomes a task by itself. Everything else, every `requirement_change` and `suggestion`, is a `task_proposals` row in
`open` for the owner; a limit reached leaves the proposal `open` with the reason and does not block the parent.
A limit that is not set (null, in the policy columns `maxChildDepth`, `maxChildrenPerTask`, `maxTokens`, `maxCost`,
`maxAttempts`, `maxReworkRounds`, `maxAutoFixes`; 0 counts as set) leaves the proposal `open` as `limit_unset`, and a tree
whose spend is not recorded leaves it `open` as `budget_unmeasured`. The workflow does not record run usage yet (no
usage input in `RecordRun`), so until the adapters report it every decomposition proposal that passes the earlier checks
stays `open` with `budget_unmeasured` (database.md, agent-adapters.md). The Control Worker start check refuses to start
without `attempt.max`, `rework.maxRounds` (positive) and `autoFix.max` (non-negative, 0 is valid).
Every task row the system creates gets its `start_workflow` outbox row in the same transaction (one repo method,
`outboxRepo.queueStart`, used by the API and by `CreateChildTasks`), so the relay starts a child's workflow like any
other task's. A decomposition proposal may state `dependsOn` (ids of earlier proposals of the same plan, contract
version 4); `CreateChildTasks` writes them as `requires_accepted` dependency rows in the child's transaction, so the child
waits in `WAITING_DEPENDENCIES` until they are ACCEPTED. A `dependsOn` target that is unknown, still `open` or not
yet a child leaves the proposal `open` as `dependency_unresolved`; since targets are always earlier children, no cycle
can form (the database guard stays as a backstop). A repeat of the call adds no task, outbox or dependency row. FAILED is final (call): work goes on in a new task with `origin_type =
continuation`.

## Replay and versions
- Workflow code in `factory/workflows/` imports only types and workflow APIs: no clock, random, network, environment or
  settings reads; time and ids come from the Workflow API; settings arrive from `LoadSettings` into the snapshot.
- Every release carries a deployment version (Worker Versioning); its general-availability status is to be checked
  (audit 8.5). Until confirmed, a code change on a live path uses `patched()`, removed by `deprecatePatch()` later.
  Live patch ids are the list `PATCHES` in `factory/workflows/patch-gate.ts`. Now: `decision-durable-outcome` (the
  durable decision handler above), `infra-backoff` (the wait schedule and the data-conflict notice of "An exhausted
  activity never ends the workflow"), `infra-stretch` (the history-pressure stretch of that wait) and `base-check` (the
  `CheckBaseMerge` step of "The base moved": a history recorded before it passes from the review to AWAITING_APPROVAL without it), `wake-before-check` (the wake count of a no-agent wait is read before `SelectAgent`, "Wake-ups") and
  `approval-base-check` (the check at the approval: a history recorded before it accepts in the `approve` Update itself) and
  `review-capacity` (the settling run's `RequestReview`, "Reviewer (D20)": a history recorded before it starts the settler without that call), `review-wait-parked`, `review-workspace` and `plan-budget` (the run cut by the allowance of the routing decision). `tests/patch-registry.test.ts` keeps the list equal to the ids the workflows use. Removal: when no open history lacks the marker, switch the call to `deprecate`, and
  drop the id from the list after the histories that carry it have closed.
- Replay of saved histories (one per state path, from integration tests) runs against new code by hand before a release
  (there is no CI, see testing.md); a failed replay stops the release.
- A release that cannot replay a running task keeps its workers online until it finishes or rolls over. The contract
  version is in every activity input (now 2: the typed `CollectResults` outcome); a machine outside the current and previous version gets
  no work (architecture, Migrations).

## Open, decided in its phase

| Point | Why it is the owner's | Phase | Until then |
|---|---|---|---|
| Repeat interval of notices (`notice.repeatHours`) | what the owner sees | 6 | an open notice is not repeated |
