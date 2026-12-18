// The names of the Git branches a task's runs work on. The server names them (the worker never does), so the run brief
// (api/run-brief.ts) and the publish step of the workflow (workflows/task-lifecycle.ts) agree on the one branch of a task.
// Pure: the workflow bundle imports it.

/** The branch of a task's work: the implementer's worktree, which the review and settling runs read, and what is published after ACCEPTED. */
export const taskBranch = (taskId: string): string => `task/${taskId}`;

/**
 * The planner's own branch. A branch can be checked out in one worktree only and the planner runs before the implementer
 * (temporal.md "Runs, their roles and their ids": each role gets its own worktree), so the planner never takes the task's branch.
 */
export const planBranch = (taskId: string): string => `plan/${taskId}`;

/**
 * The ref of the repository under which the base check keeps the tip of the target branch that a task's work conflicts with
 * (worker/git/workspace.ts `checkBaseMerge`), and which the rework brief names: a ref of the factory, never a branch of the project.
 */
export const baseRef = (branch: string): string => `refs/factory/base/${branch}`;
