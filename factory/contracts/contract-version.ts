// The contract version the server speaks (the Worker contract, api.md). One constant: the API defaults and the workflow
// state both read it. Workflow code imports this file, so it stays a plain constant with no imports of any kind.
// 2: the run result (CollectResults) carries a typed outcome (died, limit, question, unclear, review, settled) besides
// collected and schemaFinding. A worker on 1 stays supported (contract-range.ts: current and current-1).
// 3: StartAgentExecution carries the run's `role` (implement, review, settle, plan) and the `agentId` it runs as, so a review
// or a settling run gets its own agent and worktree instead of the implementer's. A worker on 2 stays supported.
// 4: a planner proposal may carry `dependsOn` (ids of earlier proposals of the same plan it waits for), which CreateChildTasks writes
// as requires_accepted dependency rows. A worker on 3 stays supported (it states no order).
export const CONTRACT_VERSION = 4;
