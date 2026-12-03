// The relay's effect for a `cleanup` order (database.md "Cleanup on command (D24)", temporal.md "Orders of the outbox"): the worktrees of
// the task are removed by the activity CleanupWorkspace on the machine that holds each one. The order names the task; PostgreSQL names
// the worktrees (`workspaces`: path and worker) and Temporal carries the activity (control/machine-orders.ts).
//
// Idempotent in three layers: the workflow id of one worktree of one order is stable, so a repeated delivery joins the finished
// workflow and runs the activity no second time; the activity itself is keyed by the worktree path and answers a removed worktree the
// same way (a `kept` answer is not stored, so a later order asks the worktree again); and a worktree already marked `cleaned` is not
// asked again. The effect returns only after the machine's answer for every worktree is written (`cleaned` or `kept`); the relay ends the
// order `sent` and closes it when no worktree of the task is left unanswered (tasks.worktreesUnanswered, outbox-relay.ts), so the order
// never ends on "the order was sent". A worktree the worker keeps (unpublished changes) is marked `kept`, which is that order's answer;
// the worktree stays for a later cleanup. A worktree with unpublished changes is never removed (owner
// decision, 1 Dec): the order has no force, the API refuses one, and the contract of CleanupWorkspace has none. The dry run of the API reads
// the same `cleanupWorktrees`, so it lists exactly the worktrees this effect asks the worker about.
import type { Repo } from "../db/repo/index.ts";
import type { MachineOrders } from "./machine-orders.ts";
import type { RelayEffects } from "./outbox-relay.ts";

export interface CleanupEffectDeps {
	readonly tasks: Pick<Repo["tasks"], "cleanupWorktrees" | "markWorktree">;
	readonly orders: Pick<MachineOrders, "cleanupWorkspace">;
	readonly now?: () => Date;
}

export const createCleanupEffect = (deps: CleanupEffectDeps): RelayEffects["cleanup"] => async (payload, row) => {
	const taskId = payload.task_id ?? payload.taskId;
	if (typeof taskId !== "string" || taskId === "") throw new Error("a cleanup order without a task id");
	// One after the other: a machine that does not answer fails the order as a whole, and the relay tries it again with its backoff.
	for (const tree of await deps.tasks.cleanupWorktrees(taskId)) {
		const result = await deps.orders.cleanupWorkspace(tree.workerId, row.id, tree.id, tree.worktreePath);
		await deps.tasks.markWorktree(tree.id, result.status === "removed" ? "cleaned" : "kept", deps.now?.());
	}
};
