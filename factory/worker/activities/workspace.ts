// PrepareWorkspace, InspectWorkspace, PublishArtifacts, CleanupWorkspace (temporal.md, Activities). Every Git call goes through
// `deps.git`, the gated Git (git-gate.ts): none of these touches Git directly, so none can run it next to a live agent.
import { ActivityError } from "../../contracts/machine-activities.ts";
import { defineActivity, type ActivityFn } from "./wrap.ts";
import type { MachineDeps } from "./deps.ts";

export function workspaceActivities(deps: MachineDeps): {
	PrepareWorkspace: ActivityFn<"PrepareWorkspace">;
	InspectWorkspace: ActivityFn<"InspectWorkspace">;
	PublishArtifacts: ActivityFn<"PublishArtifacts">;
	CleanupWorkspace: ActivityFn<"CleanupWorkspace">;
} {
	return {
		// Key: the execution id. The worktree key is the execution id, so a repeat finds its own worktree (createWorktree is idempotent).
		PrepareWorkspace: defineActivity("PrepareWorkspace", deps, async (input) => {
			const brief = await deps.api.brief(input.executionId);
			const info = await deps.git.prepare(input.repo, { key: input.executionId, branch: brief.branch, baseRef: input.baseRef });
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
		}),

		// Key: the worktree path. Refuses (kept) when the worktree holds work that is not published; never removes the branch.
		CleanupWorkspace: defineActivity("CleanupWorkspace", deps, async (input) => {
			const result = await deps.git.cleanup(input.worktreePath);
			return result.status === "kept" ? { status: "kept", reason: "unpublishedChanges" } : { status: "removed" };
		}),
	};
}
