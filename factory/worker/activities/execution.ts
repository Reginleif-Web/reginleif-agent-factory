// StartAgentExecution, MonitorExecution, StopExecution, CollectResults (temporal.md, Activities; architecture.md, "Execution on
// the machine"). The provider adapter does the provider's work; these activities add what the worker owes on top of it: the
// lookup table before any start (a repeated start never launches a second agent), the ledger, the Git rule (the unit of a run
// is dead and verified before Git is called in its worktree) and the recomputation of changed files and commits from Git.
import { AdapterError, type AgentAdapter, type UsageReport } from "../../adapters/api.ts";
import { ActivityError, AgentReport, MACHINE_CONTRACTS, MachineStateError, type ActivityHeartbeat, type RunUsageValue } from "../../contracts/machine-activities.ts";
import { runCrossed } from "../../contracts/run-budget.ts";
import { PROTECTED_PATH_RIGHT } from "../../lib/protected-paths.ts";
import { decide } from "../recovery.ts";
import { stopRun } from "../stop-run.ts";
import type { WorktreeEntry } from "../state.ts";
import { syncAgentRecord } from "../agent-records.ts";
import { defineActivity, type ActivityFn } from "./wrap.ts";
import type { MachineDeps } from "./deps.ts";

/**
 * The adapter's usage as the contract carries it. The label is always `estimated`, whatever the adapter says: no provider's
 * output format is verified yet, so a figure must not be read as a measurement (agent-adapters.md "Usage metrics per adapter").
 * A figure the adapter left out stays out.
 */
export function estimatedUsage(usage: UsageReport): RunUsageValue {
	return {
		source: "estimated",
		provider: usage.provider,
		model: usage.model,
		startedAt: usage.startedAt,
		endedAt: usage.endedAt,
		wallSeconds: usage.wallSeconds,
		...(usage.tokensIn === undefined ? {} : { tokensIn: usage.tokensIn }),
		...(usage.tokensOut === undefined ? {} : { tokensOut: usage.tokensOut }),
		...(usage.costEstimate === undefined ? {} : { costEstimate: usage.costEstimate }),
		...(usage.priceTableVersion === undefined ? {} : { priceTableVersion: usage.priceTableVersion }),
	};
}

export function executionActivities(deps: MachineDeps): {
	StartAgentExecution: ActivityFn<"StartAgentExecution">;
	MonitorExecution: ActivityFn<"MonitorExecution">;
	StopExecution: ActivityFn<"StopExecution">;
	CollectResults: ActivityFn<"CollectResults">;
} {
	const entryOf = async (executionId: string): Promise<WorktreeEntry> => {
		const entry = await deps.ledger.get(executionId);
		if (entry === null) throw new MachineStateError(`no worktree was prepared for execution ${executionId}`);
		return entry;
	};
	const adapterOf = (entry: WorktreeEntry): AgentAdapter => {
		const adapter = deps.adapters[entry.provider];
		if (adapter === undefined) throw new MachineStateError(`this machine has no ${entry.provider} adapter set up`);
		return adapter;
	};

	return {
		// Key: the execution id. The intent file is written first by the adapter (spec.json), the launch id after the launch.
		StartAgentExecution: defineActivity("StartAgentExecution", deps, async (input) => {
			const entry = await entryOf(input.executionId);
			if (entry.role !== input.role || entry.worktreePath !== input.worktreePath) {
				throw new ActivityError("BadInput", "the run's role or worktree is not the one PrepareWorkspace recorded");
			}
			const brief = await deps.api.brief(input.executionId);
			if (brief.role !== input.role || brief.agentId !== input.agentId) throw new ActivityError("BadInput", "the role or the agent of the call is not the server's");
			const adapter = adapterOf(entry);
			const store = deps.open(input.executionId);

			// The worktree's lock is held from the lookup to the end of the start: the Git gate cannot look at this worktree between.
			return deps.gate.exclusive(entry.worktreePath, async () => {
				const verdict = await decide(deps.recovery, input.executionId, entry.provider);
				if (verdict.action === "start") {
					// A Claude run has a per-call permission hook, which asks the rights check with the run's own registry token; a Codex run has
					// no such hook and gets none. The token is minted only here, where the run really starts, so a start that finds the run
					// already there (the branches below) never revokes the token the live run's hook holds.
					const registry = entry.provider === "claude" ? await deps.api.runToken(input.executionId) : undefined;
					const started = await adapter.start({
						executionId: input.executionId,
						role: brief.role,
						agentId: brief.agentId,
						worktreePath: entry.worktreePath,
						prompt: brief.prompt,
						model: brief.model,
						rights: brief.rights,
						maxSeconds: brief.maxSeconds,
						extraNetworkHosts: brief.extraNetworkHosts,
						// The worker's own record of the task's repository: what an adapter decides with (visibility), never read from the worktree.
						repositoryUrl: entry.repoUrl,
						...(input.budget === undefined ? {} : { allowance: input.budget }),
						...(registry === undefined ? {} : { registry: { apiUrl: deps.settings.api.baseUrl, token: registry.token, runId: registry.runId } }),
					});
					return { launchId: started.launchId };
				}
				if (verdict.action === "unclear") {
					// D16: the read-only inspection came first (decide ran it) and settled nothing; the retry looks again, the exhaustion blocks.
					throw new ActivityError("HeartbeatTimeout", `the execution ${input.executionId} is unclear: ${verdict.evidence.join("; ")}`);
				}
				// collect, attach, died: the run exists. A start never launches again; it answers with the run that is there.
				let launchId = await store.readLaunchId();
				if (launchId === null) {
					const probe = await deps.recovery.launcher.probe(input.executionId).catch(() => null);
					if (probe !== null) {
						await store.writeLaunchId(probe.launchId);
						launchId = probe.launchId;
					}
				}
				if (launchId === null) throw new ActivityError("HeartbeatTimeout", `the execution ${input.executionId} has run, but its launch id is not known`);
				return { launchId };
			});
		}),

		// Heartbeat details: execution id and log offset, so a retry attaches. Returns when the run is over.
		MonitorExecution: defineActivity("MonitorExecution", deps, async (input) => {
			const entry = await entryOf(input.executionId);
			const adapter = adapterOf(entry);
			const runtime = deps.runtime();
			const parsedPrevious = MACHINE_CONTRACTS.MonitorExecution.heartbeat.safeParse(runtime.previousDetails());
			let offset = Math.max(input.logOffset, parsedPrevious.success ? parsedPrevious.data.logOffset : 0);
			const allowance = input.budget ?? null;
			for (;;) {
				if (runtime.signal?.aborted === true) throw runtime.signal.reason ?? new Error("cancelled");
				let status;
				try {
					status = await adapter.getStatus(input.executionId);
				} catch (error) {
					// A folder or a table that cannot be read, or a run that never existed: the run is lost to this look, and CollectResults
					// gives the typed `unclear` or `died` outcome after its own inspection (D16).
					if (error instanceof AdapterError) return { state: "lost", logOffset: offset };
					throw error;
				}
				offset = Math.max(offset, status.outputBytes);
				const beat: ActivityHeartbeat<"MonitorExecution"> = { executionId: input.executionId, logOffset: offset };
				runtime.heartbeat(beat);
				await syncAgentRecord(deps.open(input.executionId).folder, deps.table).catch(() => undefined);
				if (status.state === "exited" || status.state === "lost") return { state: status.state, logOffset: offset };
				// The run is going: it has what it spent so far, and a figure it has not reported crosses nothing (unknown is not zero). A run that has
				// ended is not cut: its work is collected, and the spend is counted at the next start (temporal.md "Run budgets").
				if (allowance !== null) {
					const usage = estimatedUsage(status.usage);
					if (runCrossed(allowance, usage).length > 0) return { state: "over_budget", logOffset: offset, usage };
				}
				await deps.clock.sleep(deps.settings.monitorPollMs);
			}
		}),

		// Key: the execution id; only a confirmed end is remembered (the contract). The same kill-and-verify as the stop orders of the
		// heartbeat (stop-run.ts): the process tree is killed by its identity, never waiting for a grace, and the end is verified. The
		// stop of a run is one rule on this machine, whichever way it was asked for.
		StopExecution: defineActivity("StopExecution", deps, async (input) => {
			const outcome = await stopRun({
				recovery: deps.recovery,
				providerOf: async (executionId) => (await deps.ledger.get(executionId))?.provider ?? null,
				wait: (ms) => deps.clock.sleep(ms),
			}, input.executionId);
			return { confirmed: outcome.confirmed };
		}),

		// Reads the worker's own execution folder, never the `raf exec` log. Changed files and commits come from Git.
		CollectResults: defineActivity("CollectResults", deps, async (input) => {
			const entry = await entryOf(input.executionId);
			const adapter = adapterOf(entry);
			const verdict = await decide(deps.recovery, input.executionId, entry.provider);
			if (verdict.action === "attach") throw new ActivityError("HeartbeatTimeout", `the run ${input.executionId} is still alive: it is collected after its end`);
			if (verdict.action === "start") return { status: "died" as const, reason: "the run never started" };
			if (verdict.action === "unclear") return { status: "unclear" as const, reason: `the run cannot be read after the inspection: ${verdict.evidence.join("; ")}`.slice(0, 400) };
			// The run is over (finished or died). Its unit is killed and verified before anything reads the worktree (the Git rule).
			await deps.gate.guarded(entry.worktreePath, async () => undefined);
			const collected = await adapter.collectResult(input.executionId);
			const usage = estimatedUsage(collected.usage);
			// A machine run never has an engineer role (the contract's role list is the machine roles): a decision here is a fault of the adapter.
			if (collected.outcome.status === "decision") return { status: "unclear" as const, reason: "the run ended with a decision, which only a chief engineer run has", usage };
			if (collected.outcome.status !== "collected") return { ...collected.outcome, usage };
			// The branch holds the result before anyone reads it: what the implementer left uncommitted is committed here, behind the same gate,
				// so the review reads a commit and the publication pushes one (agent-adapters.md "Worktrees").
				if (entry.role === "implement") {
					// Agent-authored configuration is refused, not dropped: a change to a protected path the brief does not allow ends the run as a finding
					// and nothing is committed (security.md "Agent-authored configuration"). The brief's rights say what it allows, never the agent's report.
					const allowed = (await deps.api.brief(input.executionId)).rights.filter((right) => right.action.toLowerCase() === PROTECTED_PATH_RIGHT).map((right) => right.target);
					const committed = await deps.git.commitLeftovers(entry.worktreePath, `Agent Factory: task ${entry.taskId}, run ${entry.executionId}`, allowed);
					if (committed.refused !== undefined && committed.refused.length > 0) {
						const shown = committed.refused.slice(0, 20).join(", ");
						return { status: "schemaFinding" as const, findings: [`the run changed protected paths (Git internals, agent policy files, instruction files) that the task's brief does not allow: ${shown}${committed.refused.length > 20 ? ", ..." : ""}; nothing was committed`], usage };
					}
				}
				const changes = await deps.git.changes(entry.worktreePath, entry.baseline);
			const report = AgentReport.parse({
				...collected.outcome.report,
				changedFiles: [...changes.changedFiles],
				commits: changes.commits.map((commit) => ({ hash: commit.sha, subject: commit.subject })),
			});
			return { status: "collected" as const, report, usage };
		}),
	};
}
