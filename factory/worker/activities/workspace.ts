// PrepareWorkspace, InspectWorkspace, PublishArtifacts, CleanupWorkspace (temporal.md, Activities). Every Git call goes through
// `deps.git`, the gated Git (git-gate.ts): none of these touches Git directly, so none can run it next to a live agent.
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { ActivityError, KEPT_NOT_OLD_ENOUGH, KEPT_STILL_RUNNING, type ActivityOutput } from "../../contracts/machine-activities.ts";
import { OwnedDir } from "../../deploy/owned.ts";
import { ExecutionFolder } from "../../runner/execution-folder.ts";
import { defineActivity, type ActivityFn } from "./wrap.ts";
import type { MachineDeps } from "./deps.ts";

export function workspaceActivities(deps: MachineDeps): {
	PrepareWorkspace: ActivityFn<"PrepareWorkspace">;
	InspectWorkspace: ActivityFn<"InspectWorkspace">;
	PublishArtifacts: ActivityFn<"PublishArtifacts">;
	CheckBaseMerge: ActivityFn<"CheckBaseMerge">;
	CleanupWorkspace: ActivityFn<"CleanupWorkspace">;
	SweepExecutionFolders: ActivityFn<"SweepExecutionFolders">;
} {
	return {
		// Key: the execution id. The worktree key is the execution id, so a repeat finds its own worktree (createWorktree is idempotent).
		PrepareWorkspace: defineActivity("PrepareWorkspace", deps, async (input) => {
			const brief = await deps.api.brief(input.executionId);
			// A read-only role (a review or a settling run) gets its own worktree, detached at the commit the workflow names in `baseRef`
			// (the implementer's result): it never shares the implementer's worktree or branch (temporal.md "Runs, their roles and their ids").
			const detached = brief.role === "review" || brief.role === "settle";
			// One task owns one worktree and one branch: a later run of the implementer (a rework, a new attempt) works in the worktree the first one
			// made, never in a second one (a branch is checked out in one worktree only). The worktree is found by the ledger and asked for by its own
			// key, so Git's idempotent answer for it is the one used; only the first run of the task makes it.
			const earlier = brief.role === "implement" ? (await deps.ledger.byBranch(brief.branch)).find((entry) => entry.taskId === brief.taskId && entry.role === "implement") : undefined;
			const key = earlier === undefined ? input.executionId : basename(earlier.worktreePath);
			const info = await deps.git.prepare(input.repo, { key, branch: brief.branch, baseRef: input.baseRef, ...(detached ? { detached } : {}) });
			// The ledger is written before any agent exists: from here on the gate knows which runs hold this worktree, and the
			// baseline is what Git said before the agent started (the changes of the run are computed against it, never from a report).
			await deps.ledger.register({
				executionId: input.executionId,
				worktreePath: info.worktreePath,
				branch: info.branch,
				repoUrl: input.repo,
				provider: brief.provider,
				role: brief.role,
				runId: brief.runId,
				taskId: brief.taskId,
				baseline: { ...info.baseline, porcelain: [...info.baseline.porcelain], untracked: [...info.baseline.untracked] },
				registeredAt: deps.clock.now().toISOString(),
			});
			return { worktreePath: info.worktreePath, baseCommit: info.baseCommit };
		}),

		InspectWorkspace: defineActivity("InspectWorkspace", deps, async (input) => {
			const baseline = await deps.git.baseline(input.worktreePath);
			return { clean: baseline.porcelain.length === 0 && baseline.untracked.length === 0, head: baseline.head };
		}),

		// Key: branch@target. The branch is pushed to the repository's own publication remote, never forced; a repeat finds the remote
		// branch at the local head and pushes nothing (publishBranch looks the remote up first). The target of the contract is the
		// branch the work is meant for: it is the base of the pull request that the GitHub command line opens after the push
		// (pull-requests.ts looks the request up first, so a repeat opens no second one). A remote that is not on GitHub has no
		// request this worker can open: the answer is then the branch address, and `created` says whether the push made the branch.
		PublishArtifacts: defineActivity("PublishArtifacts", deps, async (input) => {
			const entry = (await deps.ledger.byBranch(input.branch))[0];
			if (entry === undefined) throw new ActivityError("ValidationError", `no worktree of this machine holds the branch ${input.branch}`);
			const published = await deps.git.publish(entry.worktreePath, input.branch);
			// The text of the request is the worker's own (ids the server gave), never a word the agent wrote.
			const request = await deps.pullRequests.ensure({
				repoUrl: entry.repoUrl,
				branch: input.branch,
				base: input.target,
				title: `Agent Factory: ${input.branch}`,
				body: `Opened by the Agent Factory worker of this machine.\n\nTask: ${entry.taskId}\nRun: ${entry.runId}\nBranch: ${input.branch} into ${input.target}\n`,
			});
			return request ?? { url: deps.branchUrl(entry.repoUrl, input.branch), created: published.created };
		}, {
			// The stored answer is for the head it was made at: a re-publish after new commits has another key, so it pushes them.
			stamp: async (input) => {
				const entry = (await deps.ledger.byBranch(input.branch))[0];
				return entry === undefined ? "no-worktree" : (await deps.git.baseline(entry.worktreePath)).head;
			},
		}),

		// No key and no stored answer: the target moves, so the answer is asked of Git every time (contract). The base check is the gate before a
		// task is shown to the owner for approval (temporal.md "The base moved"); it reads, and changes nothing of the worktree or the remote.
		CheckBaseMerge: defineActivity("CheckBaseMerge", deps, async (input) => {
			const entry = (await deps.ledger.byBranch(input.branch))[0];
			if (entry === undefined) throw new ActivityError("ValidationError", `no worktree of this machine holds the branch ${input.branch}`);
			const checked = await deps.git.checkBase(entry.worktreePath, input.branch, input.target);
			return checked.status === "clean" ? checked : { status: "conflict", tip: checked.tip, paths: [...checked.paths] };
		}),

		// Key: the worktree path. Refuses (kept) when the worktree holds work that is not published; never removes the branch. Only a worktree
		// that is gone is remembered (contract: `remember`): a `kept` answer is true for now, and the owner publishes later, so the next order
		// must ask the worktree again.
		CleanupWorkspace: defineActivity("CleanupWorkspace", deps, async (input) => {
			const result = await deps.git.cleanup(input.worktreePath);
			return result.status === "kept" ? { status: "kept", reason: "unpublishedChanges" } : { status: "removed" };
		}),

		// Not remembered. The retention order of this machine (database.md "Retention"): the server has said the run is ended in a task
		// in a final state; this machine decides by its own exit record, read again just before the removal, and never takes a folder
		// without one (a running execution has none). A folder it cannot read or remove is kept and the reason goes back.
		SweepExecutionFolders: defineActivity("SweepExecutionFolders", deps, async (input) => {
			const cut = new Date(input.endedBefore).getTime();
			const folders: ActivityOutput<"SweepExecutionFolders">["folders"] = [];
			for (const executionId of input.executionIds) {
				const kept = (reason: string) => folders.push({ executionId, status: "kept", reason });
				let folder: ExecutionFolder;
				try {
					folder = new ExecutionFolder(deps.layout.executions, executionId);
				} catch (error) {
					kept(error instanceof Error ? error.message : String(error));
					continue;
				}
				const exit = await folder.readExit();
				if (exit.kind === "absent") {
					// No exit record: the folder is gone, or the execution may still be running (or died without one).
					if (await lstat(folder.dir).then(() => true, () => false)) kept(KEPT_STILL_RUNNING);
					else folders.push({ executionId, status: "absent" });
					continue;
				}
				if (exit.kind !== "ok") { kept(`the exit record cannot be read (${exit.error})`); continue; }
				const ended = new Date(exit.value.endedAt).getTime();
				if (Number.isNaN(ended)) { kept(`endedAt ${exit.value.endedAt} is not a time`); continue; }
				if (ended >= cut) { kept(KEPT_NOT_OLD_ENOUGH); continue; }
				try {
					const dir = await OwnedDir.adoptExisting(folder.dir);
					if (dir === undefined) { folders.push({ executionId, status: "absent" }); continue; }
					const left = await dir.remove();
					if (left.length > 0) kept(`could not remove: ${left.join("; ")}`);
					else folders.push({ executionId, status: "removed" });
				} catch (error) {
					kept(error instanceof Error ? error.message : String(error));
				}
			}
			return { folders };
		}),
	};
}
