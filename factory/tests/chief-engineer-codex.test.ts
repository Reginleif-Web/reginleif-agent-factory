import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AdapterError, type StartInput } from "../adapters/api.ts";
import { createCodexDecisionAdapter } from "../adapters/codex/decision-adapter.ts";
import { DECISION_CODEX_VERSION, DECISION_DISABLED_FEATURES, decisionArgs, decisionCatalog } from "../adapters/codex/decision-config.ts";
import type { OwnedDir } from "../deploy/owned.ts";
import { FakeLauncher, MemoryStore } from "./adapters-claude-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const MODEL = "owner-selected-test-model"; // Invented fixture; real runs require the owner's exact installed model.
const CACHE = JSON.stringify({ models: [{ slug: MODEL, shell_type: "unified_exec", apply_patch_tool_type: "freeform", node_repl_disabled: false, experimental_supported_tools: ["clock", "test_sync_tool"], supports_search_tool: true, context_window: 128000 }] });
let scratch: OwnedDir | undefined;
afterEach(async () => { await disposeScratch(scratch); scratch = undefined; });

async function world() {
	scratch = await makeScratch("raf-codex-decision-test-");
	const base = scratch.path;
	const cache = join(base, "models.json");
	await writeFile(cache, CACHE);
	const store = new MemoryStore(join(base, "execution"));
	await mkdir(store.dir);
	const launcher = new FakeLauncher(new Map([["execution", store]]));
	let version = `codex-cli ${DECISION_CODEX_VERSION}`;
	const adapter = createCodexDecisionAdapter({ settings: { codexPath: join(base, "codex"), modelsCachePath: cache, allowedModels: [MODEL], model: MODEL }, nodePath: process.execPath, releaseDir: base,
		commands: { run: async () => ({ code: 0, stdout: version, stderr: "" }) }, openFolder: () => store, launcher, killer: { killTree: async () => undefined } });
	const input: StartInput = { executionId: "execution", role: "decide_right", agentId: "engineer", worktreePath: join(base, "empty-scratch"), prompt: "invented request: decide from the supplied data", model: MODEL, rights: [], maxSeconds: 30 };
	return { adapter, store, launcher, input, setVersion: (value: string) => { version = value; } };
}

describe("strict native Codex decision configuration", () => {
	it("strips every catalog tool capability while preserving the explicit installed model", () => {
		const catalog = JSON.parse(decisionCatalog(CACHE, MODEL)).models[0];
		assert.deepEqual({ ...catalog }, { slug: MODEL, shell_type: "disabled", apply_patch_tool_type: null, node_repl_disabled: true, experimental_supported_tools: [], supports_search_tool: false, context_window: 128000, tool_mode: "direct" });
		const args = decisionArgs(MODEL, "owner-catalog.json");
		assert.ok(args.includes("--ignore-user-config") && args.includes("--ephemeral") && args.includes("--strict-config"));
		assert.ok(args.includes("read-only") && !args.some((arg) => arg.includes("dangerously")));
		for (const name of DECISION_DISABLED_FEATURES) assert.ok(args.includes(`features.${name}=false`), name);
		for (const required of ["shell_tool", "unified_exec", "view_image", "apps", "browser_use", "computer_use", "image_generation", "multi_agent", "goals", "sleep_tool"]) assert.ok(args.includes(`features.${required}=false`), required);
		assert.ok(args.includes("tools.update_plan.enabled=false") && args.includes("tools.experimental_request_user_input.enabled=false") && args.includes("mcp_servers={}"));
	});
	it("fails closed on absent, ambiguous, or unsupported installed model metadata", () => {
		for (const [cache, model] of [[CACHE, "invented-uninstalled"], ["{}", MODEL], [JSON.stringify({ models: [{ slug: MODEL }] }), MODEL], [JSON.stringify({ models: [JSON.parse(CACHE).models[0], JSON.parse(CACHE).models[0]] }), MODEL]]) {
			assert.throws(() => decisionCatalog(cache!, model!), AdapterError);
		}
	});
});

describe("native Codex decision adapter", () => {
	it("launches only engineer roles, no tools or added rights, and refuses unaudited CLI versions before launch", async () => {
		const w = await world();
		for (const change of [{ role: "implement" as const }, { rights: [{ action: "execute", target: "anything" }] }, { extraNetworkHosts: ["example.test"] }]) {
			await assert.rejects(w.adapter.start({ ...w.input, ...change }), /no rights or tools/);
		}
		w.setVersion("codex-cli unreviewed-new-version");
		await assert.rejects(w.adapter.start(w.input), /decision-version/);
		assert.equal(w.launcher.launched.length, 0);
	});
	for (const [role, answer] of [["decide_right", { answer: "refuse", reason: "no covering clause" }], ["decide_block", { answer: "wait for the missing data", reason: "data is incomplete" }]] as const) {
		it(`runs ${role} through the runner, validates its strict answer and survives collection retry after cleanup`, async () => {
			const w = await world();
			await Promise.all([w.adapter.start({ ...w.input, role }), w.adapter.start({ ...w.input, role })]);
			assert.equal(w.launcher.launched.length, 1);
			assert.deepEqual(w.store.spec?.envAllow, ["CODEX_HOME"], "auth is inherited by path; no credentials are read or copied");
			assert.equal(w.store.spec?.maxSeconds, w.input.maxSeconds);
			const prompt = await readFile(join(w.store.dir, "codex-decision", "prompt.txt"), "utf8");
			assert.match(prompt, /You have no tools/);
			w.store.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } }) + "\n" + JSON.stringify({ type: "turn.completed" }));
			w.store.finish();
			assert.equal((await w.adapter.collectResult("execution")).outcome.status, "decision");
			await w.adapter.cleanup("execution");
			await w.adapter.start({ ...w.input, role });
			assert.equal(w.launcher.launched.length, 1);
			assert.equal((await w.adapter.collectResult("execution")).outcome.status, "decision");
		});
	}
	it("refuses extra answer fields and any unexpected native tool event", async () => {
		const w = await world();
		await w.adapter.start(w.input);
		w.store.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ answer: "refuse", reason: "fixture", extra: "unrequested" }) } }) + "\n" + JSON.stringify({ type: "turn.completed" }));
		w.store.finish();
		assert.equal((await w.adapter.collectResult("execution")).outcome.status, "schemaFinding");
		w.store.stdout = Buffer.from(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "read forbidden" } }));
		await assert.rejects(w.adapter.collectResult("execution"), /no-tools decision run/);
	});
});
