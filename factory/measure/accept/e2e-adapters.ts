// The fake model of the end-to-end lifecycle test (tests/e2e-lifecycle.test.ts): one adapter per provider, every role answered without a model, behind
// the REAL runner (a process tree like any real run, measure/fake-adapter.ts). What they do is the minimum that makes each role's wiring observable:
//   implementer (provider claude)  writes a result file into its worktree and leaves it UNCOMMITTED, like an agent that only edits; a second run
//                                  (the rework) disputes the review's finding as a technical one;
//   planner (provider codex)       answers one proposal that covers criterion c1;
//   reviewer / settle (codex)      look into THEIR OWN worktree: the verdict depends on the result file being there, so a reviewer with no workspace,
//                                  with the wrong workspace, or one that cannot see the committed result, fails the task instead of passing it.
// Round 1 of the review finds one defect (so the dispute and the settling run happen); the settling run dismisses it; round 2 passes.
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, CollectedRun, StartInput } from "../../adapters/api.ts";
import type { ExecutionStore, RunnerLauncher } from "../../adapters/runner-boundary.ts";
import { createFakeAgentAdapter } from "../fake-adapter.ts";

export const RESULT_FILE = "multiply.js";
export const FINDING_KEY = "k1";

export interface E2eLog {
	/** Every start, in order: the role, the execution and the worktree it ran in, and whether the result file was visible there. */
	readonly starts: { role: string; executionId: string; worktreePath: string; sawResult: boolean }[];
	/** Every collect, by execution id: a run is collected exactly once. */
	readonly collects: string[];
}

const report = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	actions: ["did the work"], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done", ...extra,
});

export const createE2eAdapters = (world: { open: (id: string) => ExecutionStore; launcher: RunnerLauncher; scriptsDir: string }): { claude: AgentAdapter; codex: AgentAdapter; log: E2eLog } => {
	const log: E2eLog = { starts: [], collects: [] };
	const script = (executionId: string, body: unknown): Promise<void> => writeFile(join(world.scriptsDir, `${executionId}.json`), JSON.stringify(body));
	const roles = new Map<string, string>();
	const seen = new Map<string, boolean>();
	let implementRuns = 0;
	let reviewRuns = 0;

	const implementerBase = createFakeAgentAdapter(world);
	const claude: AgentAdapter = {
		...implementerBase,
		async start(input: StartInput) {
			implementRuns += 1;
			roles.set(input.executionId, "implement");
			log.starts.push({ role: "implement", executionId: input.executionId, worktreePath: input.worktreePath, sawResult: existsSync(join(input.worktreePath, RESULT_FILE)) });
			if (implementRuns === 1) {
				// The agent edits and does not commit: the worker must commit what it left (agent-adapters.md "Worktrees").
				await writeFile(join(input.worktreePath, RESULT_FILE), "exports.multiply = (a, b) => a * b;\n");
				await script(input.executionId, { steps: [], report: report() });
			} else {
				await script(input.executionId, { steps: [], report: report({ findingAnswers: [{ key: FINDING_KEY, answer: "disputed", scope: "technical", reason: "the code is right as it is" }] }) });
			}
			return implementerBase.start(input);
		},
		async collectResult(executionId): Promise<CollectedRun> {
			log.collects.push(executionId);
			return implementerBase.collectResult(executionId);
		},
	};

	const standinBase = createFakeAgentAdapter(world);
	const codex: AgentAdapter = {
		...standinBase,
		getCapabilities: async () => ({ ...(await standinBase.getCapabilities()), roles: ["planner", "reviewer"], kinds: ["plan", "review"] }),
		async start(input: StartInput) {
			roles.set(input.executionId, input.role);
			const sawResult = existsSync(join(input.worktreePath, RESULT_FILE));
			seen.set(input.executionId, sawResult);
			log.starts.push({ role: input.role, executionId: input.executionId, worktreePath: input.worktreePath, sawResult });
			if (input.role === "plan") {
				await mkdir(world.scriptsDir, { recursive: true });
				await script(input.executionId, { steps: [], report: report({ proposals: [{ id: "p1", title: "Add multiply", requirements: "Add multiply(a, b).", covers: ["c1"] }] }) });
			} else {
				reviewRuns += 1;
				await script(input.executionId, { steps: [] });
				roles.set(`${input.executionId}#n`, String(reviewRuns));
			}
			return standinBase.start(input);
		},
		async collectResult(executionId): Promise<CollectedRun> {
			log.collects.push(executionId);
			const collected = await standinBase.collectResult(executionId);
			const role = roles.get(executionId);
			const present = seen.get(executionId) === true;
			if (role === "review") {
				const round = Number(roles.get(`${executionId}#n`));
				const findings = !present ? [{ key: "no-result", kind: "defect" as const, text: "the reviewer's worktree does not hold the implementer's result" }]
					: round === 1 ? [{ key: FINDING_KEY, kind: "defect" as const, text: "a first-round defect the implementer will dispute" }] : [];
				return { outcome: { status: "review", verdict: findings.length === 0 ? "pass" : "fail", findings }, usage: collected.usage };
			}
			if (role === "settle") {
				return { outcome: { status: "settled", outcomes: [{ key: FINDING_KEY, outcome: present ? "dismissed" : "confirmed", reason: "settled by the stand-in reviewer" }] }, usage: collected.usage };
			}
			return collected;
		},
	};
	return { claude, codex, log };
};
