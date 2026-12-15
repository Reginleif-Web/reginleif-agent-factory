import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Repo } from "../db/repo/index.ts";
import { ReadBlockFacts, engineerAvailable } from "../control/activities/run-outcomes.ts";
import { runEngineer } from "../control/activities/engineer-run.ts";
import { FakeEngineerAdapter } from "./fake-engineer-adapter.ts";
import { AdapterError } from "../adapters/api.ts";

const principal = (id: string, adapterType: string, gated = false) => ({ id, adapterType, enabled: true, configuration: { gateBlocked: gated }, capabilities: {} });
const makeRepo = (settings: Record<string, unknown>, agents: ReturnType<typeof principal>[], adapters = ["claude", "codex"]) => ({
	settings: { snapshot: async (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, settings[key]])) },
	agents: { get: async (id: string) => agents.find((agent) => agent.id === id), list: async () => agents },
	workers: { list: async () => [{ status: "online", capabilities: { adapters } }] },
	policies: { effective: async () => null }, rightsSuspensions: { openForAgent: async () => undefined },
}) as unknown as Repo;
const STOP = new Error("stop after observing the model boundary");
const spec = { role: "decide_right" as const, key: "invented-principal-request", taskId: "task", missingTask: "missing task", prompt: async () => "invented request" };

function dbStub(existing?: Record<string, unknown>) {
	let row = existing;
	let reads = 0;
	const probes = { noticeQueries: 0 };
	return {
		probes,
		select: (fields?: unknown) => ({ from: () => ({ where: () => ({ limit: async () => { if (fields) { probes.noticeQueries++; return [{ id: "open-outage-notice" }]; } reads++; return reads === 1 && row ? [row] : reads === 2 && existing ? [] : !existing && row ? [row] : []; } }) }) }),
		insert: () => ({ values: (value: Record<string, unknown>) => ({ onConflictDoNothing: async () => { row = value; } }) }),
	} as any;
}
function wiring(provider: "claude" | "codex") {
	const adapter = new FakeEngineerAdapter();
	const captured: string[] = [];
	adapter.start = async (input) => { captured.push(input.agentId); throw STOP; };
	return { adapter, captured, model: "explicit-fixture-model", maxSeconds: 30, scratchDir: () => "fixture-scratch", providerForExecution: async () => provider, pinProviderForExecution: async () => undefined };
}

describe("chief engineer provider principals", () => {
	for (const selected of ["claude", "codex"] as const) {
		it(`${selected} uses its configured eligible principal while the other provider is gated`, async () => {
			const repo = makeRepo({ "chiefEngineer.agentId": "claude-id", "chiefEngineer.claudeAgentId": "claude-id", "chiefEngineer.codexAgentId": "codex-id" }, [principal("claude-id", "claude", selected !== "claude"), principal("codex-id", "codex", selected !== "codex")]);
			const w = wiring(selected);
			await assert.rejects(runEngineer(repo, dbStub(), w, spec, new Date()), (error) => error === STOP);
			assert.deepEqual(w.captured, [`${selected}-id`]);
			assert.equal((await ReadBlockFacts(repo, { kind: "agent_question" }, w)).engineerAvailable, true);
		});
	}
	it("keeps the existing run's original principal when the owner changes the assigned principal", async () => {
		const repo = makeRepo({ "chiefEngineer.agentId": "new-claude", "chiefEngineer.claudeAgentId": "new-claude" }, [principal("old-claude", "claude"), principal("new-claude", "claude", true)]);
		const w = wiring("claude"); // The run's pinned provider, even if the global selection has changed.
		await assert.rejects(runEngineer(repo, dbStub({ id: "run", taskId: "task", executionId: "existing-execution", agentId: "old-claude", status: "running" }), w, spec, new Date()), (error) => error === STOP);
		assert.deepEqual(w.captured, ["old-claude"]);
	});
	it("refuses an explicit mismatched adapter and never picks an arbitrary eligible agent", async () => {
		const repo = makeRepo({ "chiefEngineer.agentId": "claude-id", "chiefEngineer.codexAgentId": "claude-id" }, [principal("claude-id", "claude"), principal("unassigned-codex", "codex")]);
		const w = wiring("codex");
		assert.equal((await runEngineer(repo, dbStub(), w, spec, new Date())).kind, "waiting");
		assert.deepEqual(w.captured, []);
		assert.equal((await ReadBlockFacts(repo, { kind: "agent_question" }, w)).engineerAvailable, false);
	});
	it("preserves worker availability and legacy assignment rules", async () => {
		const repo = makeRepo({ "chiefEngineer.agentId": "claude-id" }, [principal("claude-id", "claude")], ["codex"]);
		assert.equal(await engineerAvailable(repo), false);
		assert.equal((await ReadBlockFacts(repo, { kind: "agent_question" }, wiring("codex"))).engineerAvailable, false);
	});
	it("a switched provider missing its configuration uses the outage notice path before any model call", async () => {
		const repo = makeRepo({ "chiefEngineer.agentId": "claude-id", "chiefEngineer.codexAgentId": "codex-id" }, [principal("claude-id", "claude", true), principal("codex-id", "codex")]);
		const w = wiring("codex");
		w.pinProviderForExecution = async () => { throw new AdapterError("EnvironmentFailed", "worker.json has no chiefEngineerCodex block"); };
		const db = dbStub();
		assert.deepEqual(await runEngineer(repo, db, w, spec, new Date()), { kind: "waiting", reason: "adapter_error" });
		assert.equal(db.probes.noticeQueries, 1, "the existing owner outage notice is checked rather than silently retrying");
		assert.deepEqual(w.captured, []);
	});
});
