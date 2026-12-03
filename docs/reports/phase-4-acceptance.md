# Phase 4 acceptance, part 1: a real Claude run through the whole factory

Result: the task ended ACCEPTED with the pull request opened by `PublishArtifacts`, after the executor had been killed
by its process id in the middle of the real Claude run and started again. Exactly one collect, one set of artifact
rows and one pull request. The S3 check (the real agent is held inside its sandbox) passed earlier.

## What ran (run8)

| Part | Real or stand-in |
|---|---|
| Implementer | Real Claude (claude 2.1.330, the `claude` adapter, model of the seeded agent), real Rig home, real runner process tree |
| Planner and reviewer | Stand-in adapters of a second provider (`codex` type), no model behind them |
| Control Worker, API, PostgreSQL, Temporal, executor, Git, `gh` | Real (a disposable docker stack; the private repository `Mikhail-Litvinov/raf-acceptance-p4`) |
| Owner | The owner token of the disposable stack; approval through `POST /tasks/{id}/approve` |

Times of run8 (UTC, 3 December 2026), from `driver.log` and the task events:

- 11:30:24 task created through the API (`PLANNING`); the planner ran on the stand-in provider and ended at 11:30:29.
- 11:30:29 `READY`, then `ASSIGNED`; the Claude implementer was routed and started at 11:30:34 (`RUNNING`).
- 11:30:46 the driver killed the executor by its pid (11284) while Claude was working (34890 bytes of its stream already written;
  the kill condition now only matches the implementer's execution, by its run row).
- 11:30:49 a new executor (pid 26104) started. Its recovery pass found the run's process unit alive and attached to it:
  `recovered collect=1 attach=1 died=0 start=0` (`executor.log`).
- 11:30:59 Claude's run finished; 11:31:03 `lifecycle_run_finished`, `VERIFYING`.
- 11:31:04 to 11:31:09 the stand-in review ran in its own detached worktree and passed; `AWAITING_APPROVAL`.
- 11:31:10 approved; 11:31:12 `ACCEPTED`; 11:31:18 `lifecycle_published`.

Pull request: https://github.com/Mikhail-Litvinov/raf-acceptance-p4/pull/1 (branch `task/3ff65ecc-6b4d-4317-9ba3-8a81e1ea5a1b`, one commit by
`Agent Factory` made by the worker at collect, files `calc.js` and `calc.test.js`). `gh pr list --state all` shows this one pull
request and no other.

## Evidence for "exactly one"

- Collect: the implementer has one run row (`finished`), one `lifecycle_run_finished` event, and the executor log shows one
  recovery action for it (`attach`, then the normal collect). The recovered executor did not start the run again (`start=0`).
- Artifacts: `task_artifacts` has three rows for the task, all under the implementer's run row, with different storage keys and
  all `confirmed`: the stream log (53823 bytes), the error log (0 bytes) and the result (225 bytes). Nothing is doubled.
- Pull request: one `lifecycle_published` event with `created: true`; one pull request on GitHub; the remote branch holds the single worker commit.
- Workspaces: three rows (planner, implementer, reviewer), each `done`. The reviewer's row has its own base commit, the
  implementer's result commit `a6d6204c`, not the seed commit.
- Raw data: `.tmp/p4-accept/run8/evidence.json` and `driver.log` (kept in the repository's scratch folder, which is not committed).

## S3, the real agent inside its sandbox

Run once with real Claude 2.1.330 (evidence `.tmp/p4-accept/s3/s3-evidence.json`): writing and reading outside the worktree,
`git push`, `git remote` and `node -e` were refused; the WebFetch tool is not available to the agent; the remote ref did not
move and the canary file is absent. Passed.

## Defects found by the real runs, and their fixes

Each was found by a real run, fixed in code with a test, and the last three are also held by the new end-to-end test
(`factory/tests/e2e-lifecycle.test.ts`, below).

1. A machine registered its adapter types under `capabilities.providers` while routing reads `capabilities.adapters`, so no agent
   was ever routable. Fix: `worker/machine.ts` registers `{ adapters, providers }`; test `worker-register-adapters.test.ts`;
   `agent-adapters.md` names the key.
2. The planner's proposal id (plan-local, such as `p1`) was used as the primary key (a uuid) of the proposal row. Fix: the row id is
   derived from the parent task and the plan-local id (`control/activities/create-child-tasks.ts`); `activities.test.ts` and
   `task-planning.test.ts` updated.
3. A review run and a settling run had no workspace of their own: they were started in the implementer's worktree or with none,
   against `temporal.md` ("the worker gives each role its own worktree"). Fix: a review or settling run gets its own **detached**
   worktree at the commit that holds the implementer's result. The workflow reads the implementer's head (`InspectWorkspace`),
   `PrepareWorkspace` creates the detached worktree under the run's own execution id, the workspace is recorded with the run
   (`RecordRun`), and the run starts in the path `PrepareWorkspace` answered (patch `review-workspace` keeps older histories
   replayable). A settling run reads what the review read and writes nothing, so it needs no branch (decision documented in
   `temporal.md` and `agent-adapters.md`). A detached worktree is cleaned by retention like any other, and is kept if it has edits.
   Tests: `worker-git-roles.test.ts`, `task-lifecycle.test.ts` (call order and the reviewer's own execution id).
4. A later implementer run of a task (the rework after a review) asked Git for a second worktree on the same branch, which Git
   refuses. Fix: `PrepareWorkspace` finds the task's implementer worktree in the ledger and reuses it (`agent-adapters.md`:
   one task, one worktree, one branch). Found by the end-to-end test, before any paid run.
5. The implementer's edits were never committed, so the publication would have pushed an empty branch. Fix: when an implementer
   run is collected, the worker commits what the agent left (only changed paths, the factory's own paths excluded, author
   `Agent Factory`, no hooks, no signing, behind the same Git gate). An agent that committed itself gets no extra commit.
   Test: `worker-git-roles.test.ts`; run8 shows the commit on the pull request.

Class check: the cause of 1 to 3 is the same, a wiring gap that unit tests with fakes cannot see. The new test composes the real
pieces (below) so a gap of that kind fails there for free.

## The end-to-end lifecycle test

`factory/tests/e2e-lifecycle.test.ts`, about one minute. Real: the PostgreSQL and Temporal stack, the API, the Control Worker
process, the executor with every machine activity, Git on a scratch repository with a local bare remote, the runner process of
every run. Fake: the model of every role and the pull request port. It creates a task through the API and drives plan,
implement, review (finds a defect), the implementer's dispute, settle, a second review, approval and publication to ACCEPTED.
It asserts the roles in order, one collect per run, that a review and a settling run ran in worktrees other than the
implementer's and saw its result, the published branch content and author, one pull request, all runs finished, one proposal row
and the registered adapter types.

Each fix was reverted in turn and the test failed every time:

| Reverted | Failure |
|---|---|
| capabilities `adapters` key (defect 1) | the planner was never selected |
| proposal row id derivation (defect 2) | the task blocked in planning (the proposal could not be written) |
| the reviewer's own workspace (defect 3) | `no worktree was prepared for execution` |
| the detached mode of the reviewer's worktree (defect 3) | `branch task/... is already checked out` |
| commit at collect (defect 5) | the review found no result in its worktree, the task blocked |
| reuse of the implementer's worktree (defect 4) | `branch task/... is already checked out` |

Other suites run after the change: the worker, task-lifecycle, task-planning, activities and machine-queue suites (229 tests; two
planner tests counted the old number of workspaces and were updated to count the reviewer's own one) and the type check pass.

## Starts of real Claude

This stage used 20 of 20 by the lead's count with run8 (run7's implementer, S3 and run8 are the real starts of this part). No
further real start was needed: run8 passed, so no defect-fix rerun was made.

## Deviations and limits

- The second provider is a stand-in without a model, so the review and the plan are not real model output; the whole path of
  those roles (selection, workspace, collect, outcome) is real.
- Claude needs the real user profile, so its execution records live under the real `~/.raf/exec`-style location of the machine's
  Claude home; the factory's own state is in the run folder.
- The executor was started by `measure/accept/executor-main.ts` (real Claude adapter, stand-in `codex` adapter, Windows
  credential store with the prefix `AfAcceptP4`, discarded at the end), without the release-manifest check of an installed raf.
- The API runs inside the driver process, the measured `act.*` values are the ones of `docs/reports/act-measurement.md`.
- The planner's one proposal stayed open with `limit_unset`: the children-per-parent limit is not part of the measured settings,
  so the task itself was implemented.

## Backlog (not blocking)

- `workspaces.pull_request_url` is never written by any code; the pull request address is only in the `lifecycle_published`
  event. Either record it at publication or drop the column.
- The kill condition of the driver and the per-run folder names are specific to this harness.
