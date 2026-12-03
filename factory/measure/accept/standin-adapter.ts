// The stand-in of the second provider in the phase 4 acceptance run. Phase 4 has no live Codex (owner's decision), but the task workflow
// asks for a planner run and for a reviewer of ANOTHER provider than the implementer (D20), so the acceptance machine serves the provider
// `codex` with this adapter: it starts the real runner around the repository's stand-in agent (a process tree like any real run), and
// answers a planner run with one proposal and a reviewer run with the verdict `pass`. Only the implementer is a real Claude run.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentAdapter, CollectedRun, StartInput } from "../../adapters/api.ts";
import type { ExecutionStore, RunnerLauncher } from "../../adapters/runner-boundary.ts";
import { createFakeAgentAdapter } from "../fake-adapter.ts";

const planReport = (): unknown => ({
	actions: ["planned the work"], changedFiles: [], commits: [], testResults: [], artifacts: [], problems: [], uncheckedScenarios: [], requirementDeviations: [], finalStatus: "done",
	proposals: [{ id: "p1", title: "Add multiply to calc.js", requirements: "Add multiply(a, b) to calc.js and a test for it in calc.test.js.", covers: ["c1"] }],
});

export const createStandinAdapter = (world: { open: (id: string) => ExecutionStore; launcher: RunnerLauncher; scriptsDir: string }): AgentAdapter => {
	const base = createFakeAgentAdapter(world);
	const roles = new Map<string, string>();
	return {
		...base,
		getCapabilities: async () => ({ ...(await base.getCapabilities()), roles: ["planner", "reviewer"], kinds: ["plan", "review"] }),
		async start(input: StartInput) {
			roles.set(input.executionId, input.role);
			if (input.role === "plan") await writeFile(join(world.scriptsDir, `${input.executionId}.json`), JSON.stringify({ steps: [], report: planReport() }));
			return base.start(input);
		},
		async collectResult(executionId): Promise<CollectedRun> {
			const collected = await base.collectResult(executionId);
			if (roles.get(executionId) === "review" || roles.get(executionId) === "settle") {
				return { outcome: { status: "review", verdict: "pass", findings: [] }, usage: collected.usage };
			}
			return collected;
		},
	};
};
