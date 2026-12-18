// The role ceiling (database.md "Run roles and independence", migration 0031): a run takes the role `implementer` (writes into a working copy) or `generator` (makes files
// or text) only for an agent that may. The agent states its roles in `capabilities.roles`; one that states none is an agent from before roles were recorded and keeps
// working; the provider is no part of the rule (a Codex agent is of provider openai). This is one of four layers (the routing filter, the machine's refusal,
// the adapter's tools, this trigger): it must refuse on its own.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { migrate } from "../db/migrate.ts";
import { PROVIDERS, isCliProvider } from "../contracts/providers.ts";
import { connectBench, createDatabaseBench, jsonb } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let control: ReturnType<typeof connectBench>;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	control = connectBench(bench.controlUrl);
});
after(async () => {
	await control?.end();
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

const agentOf = async (provider: string, capabilities: unknown): Promise<string> => {
	const id = randomUUID();
	await migrator`INSERT INTO agents (id, provider, capabilities) VALUES (${id}, ${provider}, ${capabilities === null ? null : jsonb(capabilities)}::text::jsonb)`;
	return id;
};
const taskOf = async (): Promise<string> => {
	const task = randomUUID();
	await migrator`INSERT INTO tasks (id, depth, status) VALUES (${task}, 0, 'RUNNING')`;
	return task;
};
const run = async (sql: typeof migrator, agent: string, role: string): Promise<void> => {
	await sql`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${randomUUID()}, ${await taskOf()}, ${agent}, ${role})`;
};

describe("the implementer role", () => {
	it("is refused to an agent whose capabilities state roles without it, as the control role too", async () => {
		const agent = await agentOf("claude", { roles: ["planner", "reviewer"] });
		await assert.rejects(run(migrator, agent, "implementer"), /does not state the role implementer/);
		await assert.rejects(run(control, agent, "implementer"), /does not state the role implementer/);
	});

	it("is given to an agent that states it, as the current adapters do", async () => {
		await run(migrator, await agentOf("claude", { roles: ["planner", "implementer", "reviewer"], tools: [], verified: [] }), "implementer");
		await run(control, await agentOf("codex", { roles: ["planner", "implementer", "reviewer"] }), "implementer");
	});

	it("is given to an agent from before roles were recorded: capabilities with no roles, empty, or null", async () => {
		for (const capabilities of [{ verified: ["code"], tools: ["Bash"], cost: 1 }, {}, null, { roles: "implementer" }]) {
			await run(migrator, await agentOf("claude", capabilities), "implementer");
		}
	});

	it("is refused to the model APIs and the generator by the roles they state, and the provider is no part of the rule", async () => {
		// The roles the model-API adapters state (planner, reviewer, generator; never implementer): a model API cannot take the role.
		for (const provider of PROVIDERS.filter((p) => !isCliProvider(p))) {
			await assert.rejects(run(migrator, await agentOf(provider, { roles: ["planner", "reviewer", "generator"] }), "implementer"), /does not state the role implementer/, provider);
		}
		// A Codex agent is of provider `openai` (the independence of a review compares providers), and works as an implementer.
		await run(migrator, await agentOf("openai", { roles: ["planner", "implementer", "reviewer"] }), "implementer");
		await run(migrator, await agentOf("openai", {}), "implementer");
	});

	it("is not given by changing the run afterwards", async () => {
		const agent = await agentOf("claude", { roles: ["reviewer"] });
		const task = await taskOf();
		const runId = randomUUID();
		await migrator`INSERT INTO task_runs (id, task_id, agent_id, role) VALUES (${runId}, ${task}, ${agent}, 'reviewer')`;
		await assert.rejects(migrator`UPDATE task_runs SET role = 'implementer' WHERE id = ${runId}`, /does not state the role implementer/);
		const other = await agentOf("openai", { roles: ["planner", "reviewer", "generator"] });
		const implementer = randomUUID();
		await migrator`INSERT INTO task_runs (id, task_id, role) VALUES (${implementer}, ${task}, 'implementer')`;
		await assert.rejects(migrator`UPDATE task_runs SET agent_id = ${other} WHERE id = ${implementer}`, /does not state the role implementer/);
	});
});

describe("the other roles", () => {
	it("leave a planner and a reviewer run of a model API alone: its ceiling is the implementer", async () => {
		const agent = await agentOf("openai", { roles: ["planner", "reviewer", "generator"] });
		await run(migrator, agent, "planner");
		await run(migrator, agent, "reviewer");
	});

	it("give the generator role to an agent that states it, and refuse it to one that states roles without it", async () => {
		await run(migrator, await agentOf("comfyui", { roles: ["generator"] }), "generator");
		await run(migrator, await agentOf("openai", { roles: ["planner", "generator"] }), "generator");
		await assert.rejects(run(migrator, await agentOf("claude", { roles: ["planner", "implementer", "reviewer"] }), "generator"), /does not state the role generator/);
		await assert.rejects(run(migrator, await agentOf("lmstudio", { roles: ["planner"] }), "generator"), /does not state the role generator/);
	});

	it("do not restrict a run that names no agent", async () => {
		await migrator`INSERT INTO task_runs (id, task_id, role) VALUES (${randomUUID()}, ${await taskOf()}, 'implementer')`;
	});
});
