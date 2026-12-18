// The class "a transient refusal of the machine must not end a task" (temporal.md "Retry classes"): the Git gate's refusals
// (a run still alive, a process table that cannot be read, a unit not yet verified dead: "Git waits"), a Git failure that is
// not the caller's fault, an adapter that is unclear and the server that is unreachable are all retried failures. Which error
// kind carries them is chosen from the activity's contract list (worker/activities/wrap.ts `fitKind`); the lifecycle's
// non-retryable list (workflows/task-lifecycle.ts `MACHINE_NON_RETRYABLE`) decides whether Temporal retries that kind. So for
// EVERY machine activity the kind picked for a transient cause must be retried, whatever the contract lists; a permanent cause
// (a worktree the worker never prepared) must stay non-retryable.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { busyRefusal } from "../adapters/codex/adapter.ts";
import { ActivityError, ERROR_CLASS_OF, MachineStateError, MACHINE_ACTIVITY_NAMES, contractOf } from "../contracts/machine-activities.ts";
import { WorkerApiRefused } from "../worker/client.ts";
import { asTemporalFailure, toActivityError } from "../worker/activities/wrap.ts";
import { GitGateRefused } from "../worker/git-gate.ts";
import { GitLayerError } from "../worker/git/index.ts";
import { MACHINE_NON_RETRYABLE } from "../workflows/task-lifecycle.ts";

const transientCauses: [string, unknown][] = [
	["the gate: a run of the worktree is still alive", new GitGateRefused("live", "run-1", "run run-1 is still alive in the worktree: Git waits for its end")],
	["the gate: a process table that cannot be read", new GitGateRefused("unclear", "run-1", "run run-1 cannot be read (process table): Git waits")],
	["the gate: the process unit is not verified dead", new GitGateRefused("unverified", "run-1", "the process unit of run run-1 is not verified dead: powershell timed out")],
	["Git failed for a reason that is not the caller's (a lock, a busy disk)", new GitLayerError("GitFailed", "index.lock exists")],
	["an adapter answer that is unclear", new AdapterError("Unclear", "the adapter could not tell")],
	["the server is unreachable", new WorkerApiRefused(503, "the server does not answer")],
	// One Codex job at a time on a machine (agent-adapters.md "Routing"): a start that meets a live job is refused until that job ends. A review or a
	// settling run is started on the machine of its task and is not routed, so it can meet one; it waits, it never ends the task.
	// A missing or unreadable state of the machine is not the task's fault: never `invalid`, so never FAILED (the class of the review-pass base check).
	["the gate: a worktree the worker never prepared", new GitGateRefused("unknown-worktree", null, "/x is not a worktree this worker prepared")],
	["no worktree of this machine holds the branch", new MachineStateError("no worktree of this machine holds the branch task/x")],
	["the Git layer: the worktree is gone", new GitLayerError("WorktreeMissing", "worktree does not exist")],
	["the Git layer: the repository is missing", new GitLayerError("RepoMissing", "repository directory is missing")],
	["an adapter whose environment is unusable", new AdapterError("EnvironmentFailed", "the program is not installed")],
	["a start of a machine-exclusive adapter while another job of it has not ended", busyRefusal(["job-1"])],
];

/** What Temporal does with the failure the worker raises: the flag the worker sets, and the list the workflow adds. */
const retried = (error: unknown): boolean => {
	assert.ok(error instanceof ActivityError, `an activity error, got ${String(error)}`);
	const failure = asTemporalFailure(error) as { nonRetryable?: boolean; type?: string };
	return failure.nonRetryable !== true && !MACHINE_NON_RETRYABLE.includes(error.kind);
};

describe("every machine activity: a transient cause is a retried failure", () => {
	for (const name of MACHINE_ACTIVITY_NAMES) {
		describe(name, () => {
			for (const [label, cause] of transientCauses) {
				test(label, () => {
					const error = toActivityError(name, cause);
					assert.ok(error instanceof ActivityError, "the cause becomes an activity error of the contract");
					assert.ok(contractOf(name).errors.includes(error.kind), `${error.kind} is a kind ${name} lists`);
					assert.notEqual(error.errorClass, "invalid", `${error.kind} is not an invalid-input kind`);
					assert.equal(retried(error), true, `${error.kind} must be retried (a failure type of ${MACHINE_NON_RETRYABLE.join(", ")} ends the lifecycle's step)`);
				});
			}

			// An activity whose contract lists no invalid kind has no way to say "permanent": it keeps the retried kind (a gap of those
			// contracts, reported in the fix's notes, not a rule of this test).
			const listsInvalid = contractOf(name).errors.some((kind) => ERROR_CLASS_OF[kind] === "invalid");
			if (listsInvalid) {
				test("a wrong argument is permanent: non-retryable, a kind of the invalid class", () => {
					const error = toActivityError(name, new GitLayerError("BadInput", "invalid branch name: -x"));
					assert.ok(error instanceof ActivityError);
					assert.equal(error.errorClass, "invalid");
					assert.equal(retried(error), false);
				});
			}

			test("the contract lists a kind that Temporal retries, so a transient cause can always be said", () => {
				const listed = contractOf(name).errors;
				assert.ok(listed.some((kind) => ERROR_CLASS_OF[kind] === "infra" || ERROR_CLASS_OF[kind] === "workerLost"), `${name} lists ${listed.join(", ")}`);
			});
		});
	}
});
