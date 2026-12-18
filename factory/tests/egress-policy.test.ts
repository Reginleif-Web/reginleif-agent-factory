// Which providers may receive a project's content (database.md "Policies, limits and budgets", migration 0031): OpenAI only when the project's effective policy lists it,
// which no policy does by default; the subscription agents and the local LM Studio are not restricted. Probe category `egress-gate` (the repo half; the send-side check is
// the adapter's). Real database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { PROVIDERS } from "../contracts/providers.ts";
import { migrate } from "../db/migrate.ts";
import { createRepo, type Repo } from "../db/repo/index.ts";
import { connectBench, createDatabaseBench } from "./database-bench.ts";

const benchPromise = createDatabaseBench(import.meta.url);
let migrator: ReturnType<typeof connectBench>;
let repo: Repo;

before(async () => {
	const bench = await benchPromise;
	await migrate({ url: bench.migratorUrl });
	migrator = connectBench(bench.migratorUrl);
	repo = createRepo(drizzle(migrator));
});
after(async () => {
	await migrator?.end();
	await (await benchPromise)?.dispose();
});

const project = async (): Promise<string> => {
	const id = randomUUID();
	await repo.projects.create({ id, name: `p-${id}`, workspacePolicy: "worktree" });
	return id;
};

describe("the providers a project's content may go to", () => {
	it("lists none by default: a policy made without the field has an empty list, so OpenAI is absent", async () => {
		const policy = await repo.policies.create({ id: randomUUID(), projectId: null });
		assert.deepEqual(policy.egressProviders, []);
		const column = (await migrator`SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'execution_policies' AND column_name = 'egress_providers'`)[0]!;
		assert.match(String(column.column_default), /ARRAY\[\]/);
		assert.equal(column.is_nullable, "NO");
	});

	it("refuses OpenAI to a project with no policy of its own and a global one that does not list it, and allows every other provider", async () => {
		const id = await project();
		for (const provider of PROVIDERS) assert.equal(await repo.policies.allowsEgress(id, provider), provider !== "openai", provider);
		assert.equal(await repo.policies.allowsEgress(null, "openai"), false);
	});

	it("allows OpenAI to the project whose policy lists it, and to no other project", async () => {
		const [opted, other] = [await project(), await project()];
		await repo.policies.create({ id: randomUUID(), projectId: opted, egressProviders: ["openai"] });
		await repo.policies.create({ id: randomUUID(), projectId: other });
		assert.equal(await repo.policies.allowsEgress(opted, "openai"), true);
		assert.equal(await repo.policies.allowsEgress(other, "openai"), false);
		assert.equal(await repo.policies.allowsEgress(await project(), "openai"), false);
	});

	it("follows the latest version of the project's policy: a version without OpenAI takes the permission back", async () => {
		const id = await project();
		await repo.policies.create({ id: randomUUID(), projectId: id, egressProviders: ["openai"] });
		assert.equal(await repo.policies.allowsEgress(id, "openai"), true);
		await repo.policies.create({ id: randomUUID(), projectId: id, egressProviders: [] });
		assert.equal(await repo.policies.allowsEgress(id, "openai"), false);
	});

	it("takes the global policy for a project with none of its own", async () => {
		const id = await project();
		await repo.policies.create({ id: randomUUID(), projectId: null, egressProviders: ["openai"] });
		assert.equal(await repo.policies.allowsEgress(id, "openai"), true);
		await repo.policies.create({ id: randomUUID(), projectId: null, egressProviders: [] });
		assert.equal(await repo.policies.allowsEgress(id, "openai"), false);
	});

	it("refuses a provider it does not know, listed or not", async () => {
		const id = await project();
		await repo.policies.create({ id: randomUUID(), projectId: id, egressProviders: ["somebody"] });
		assert.equal(await repo.policies.allowsEgress(id, "somebody"), false);
		assert.equal(await repo.policies.allowsEgress(id, "OpenAI"), false);
	});
});
