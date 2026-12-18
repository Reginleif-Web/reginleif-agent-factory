// The machine activities of the executor over a real runner and a stand-in agent: the whole lifecycle in order, the
// idempotency keys of the contract (the same keys the fakes use), repeated calls that do nothing again, the error kinds, and the
// two proofs of security.md: env-allowlist (T5) and secret-canary (T12) over every sink the worker writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { ActivityError, CONTRACT_VERSION, MACHINE_ACTIVITY_NAMES, SAMPLE_INPUTS, contractOf, type MachineActivityName } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { createWorkerApi } from "../worker/client.ts";
import { redact } from "../worker/credentials.ts";
import { briefOf, CANARY, everyFileText, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";

const V = CONTRACT_VERSION;
const CHECK = { checkId: "unit", command: process.execPath, args: ["-e", "console.log(JSON.stringify(process.env))"] };

const run = async (world: World, id: string, steps: unknown[] = [{ env: true }], checks: (typeof CHECK)[] = [CHECK]) => {
	const machine = world.machine();
	const acts = createMachineActivities(machine.deps);
	world.api.briefs.set(id, briefOf(id, { checks }));
	world.script(id, steps);
	const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
	await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
	await acts.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
	return { machine, acts, worktreePath: prepared.worktreePath };
};

describe("the activities in order, with the keys of the contract", () => {
	test("every activity of the catalog runs, and each remembered answer is stored under the contract's own key", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-all";
		const { machine, acts, worktreePath } = await run(world, id);
		const inputs: Partial<Record<MachineActivityName, unknown>> = {
			PrepareWorkspace: { contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" },
			StartAgentExecution: { contractVersion: V, executionId: id, worktreePath, role: "implement", agentId: "agent-1" },
			StopExecution: { contractVersion: V, executionId: id },
			UploadResults: { contractVersion: V, executionId: id, fileHash: id },
			RunAutomatedChecks: { contractVersion: V, executionId: id, checkId: "unit" },
			PublishArtifacts: { contractVersion: V, branch: `task/${id}`, target: "main" },
			CleanupWorkspace: { contractVersion: V, worktreePath },
		};

		const collected = (await acts.CollectResults({ contractVersion: V, executionId: id })) as { status: string };
		assert.equal(collected.status, "collected");
		assert.deepEqual(await acts.InspectWorkspace({ contractVersion: V, worktreePath }), { clean: true, head: "base-1" });
		assert.deepEqual(await acts.StopExecution(inputs.StopExecution), { confirmed: true });
		const uploaded = (await acts.UploadResults(inputs.UploadResults)) as { uploadedHash: string };
		assert.equal(uploaded.uploadedHash, id);
		const names = world.api.uploads.map((upload) => (upload.upload.metadata as { name: string }).name).sort();
		assert.deepEqual(names, ["result.json", "stderr.log", "stdout.log"], "the standard set: both streams and the result record");
		const check = (await acts.RunAutomatedChecks(inputs.RunAutomatedChecks)) as { status: string; exitCode: number };
		assert.equal(check.status, "passed");
		assert.equal(check.exitCode, 0);
		assert.deepEqual(await acts.PublishArtifacts(inputs.PublishArtifacts), { url: "https://example.invalid/owner/repo/pull/1", created: true });
		assert.deepEqual(await acts.CleanupWorkspace(inputs.CleanupWorkspace), { status: "removed" });
		assert.deepEqual(await acts.ReconcileMachine({ contractVersion: V }), { registered: true });

		for (const [name, input] of Object.entries(inputs) as [MachineActivityName, unknown][]) {
			const contract = contractOf(name);
			// PublishArtifacts' answer is for one head commit: the worker adds the head to the contract's key (workspace.ts, `stamp`).
			const key = `${contract.key(contract.input.parse(input))}${name === "PublishArtifacts" ? "#base-1" : ""}`;
			assert.ok(key !== undefined && contract.remember !== null, `${name} has a key`);
			assert.notEqual(await machine.deps.results.get(name, key), undefined, `${name} is stored under ${key}`);
		}
		assert.equal(MACHINE_ACTIVITY_NAMES.length, 14);
		for (const name of MACHINE_ACTIVITY_NAMES) assert.equal(typeof acts[name], "function", `${name} is implemented`);
	});

	test("a repeated call returns the stored answer and does nothing again", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-repeat";
		const { acts, worktreePath } = await run(world, id);
		// The head lookup of a publish (`git:baseline`) is a read that every call of PublishArtifacts makes; what must not repeat is the work.
		const work = () => world.git.events.filter((event) => !event.startsWith("git:baseline")).length;
		const before = work();
		await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" });
		await acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "main" });
		const afterFirst = work();
		await acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "main" });
		await acts.CleanupWorkspace({ contractVersion: V, worktreePath });
		const cleanups = world.git.events.filter((event) => event.startsWith("git:cleanup")).length;
		await acts.CleanupWorkspace({ contractVersion: V, worktreePath });
		assert.equal(world.git.events.filter((event) => event.startsWith("git:prepare")).length, 1, "PrepareWorkspace ran once");
		assert.equal(work(), afterFirst + cleanups, "the second publish and the second cleanup touched nothing");
		assert.ok(afterFirst > before);
		assert.equal(world.git.events.filter((event) => event.startsWith("git:publish")).length, 1);
		assert.equal(world.git.events.filter((event) => event.startsWith("git:cleanup")).length, 1);
	});

	test("input that breaks the contract is BadInput, not a crash", async (t) => {
		const world = await makeWorld(t);
		const acts = createMachineActivities(world.machine().deps);
		for (const name of MACHINE_ACTIVITY_NAMES) {
			await assert.rejects(acts[name]({ ...(SAMPLE_INPUTS[name] as object), contractVersion: 999 }), (error: unknown) => error instanceof ActivityError && error.kind === "BadInput", name);
		}
	});

	test("a start without PrepareWorkspace is refused, and the agent of the call must be the server's", async (t) => {
		const world = await makeWorld(t);
		const id = "exec-bad";
		const acts = createMachineActivities(world.machine().deps);
		world.api.briefs.set(id, briefOf(id));
		await assert.rejects(acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: join(world.worktrees, id), role: "implement", agentId: "agent-1" }), (error: unknown) => error instanceof ActivityError && error.kind === "HeartbeatTimeout" && error.errorClass !== "invalid" && error.retryable);
		const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
		await assert.rejects(acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "another-agent" }), (error: unknown) => error instanceof ActivityError && error.kind === "BadInput");
		assert.equal(world.launcher.launchesOf(id), 0);
	});

	test("a Claude start hands the run's registry token and the API address to the adapter; a Codex start gets none and asks for none", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const seen: { executionId: string; registry?: { apiUrl: string; token: string; runId: string } }[] = [];
		const real = world.runnerAdapter();
		// The same runner as every other test, seen from outside: what `start` was given.
		const watched = new Proxy(real, {
			get: (target, property) => {
				if (property === "start") return async (input: (typeof seen)[number]) => { seen.push(input); return target.start(input as never); };
				const value = Reflect.get(target, property) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const acts = createMachineActivities(world.machine({ adapters: { claude: watched, codex: watched } }).deps);
		const worktrees = new Map<string, string>();
		for (const [id, provider] of [["exec-claude-token", "claude"], ["exec-codex-token", "codex"]] as const) {
			world.api.briefs.set(id, briefOf(id, { provider }));
			world.script(id, [{ env: true }]);
			const prepared = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
			worktrees.set(id, prepared.worktreePath);
			await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: prepared.worktreePath, role: "implement", agentId: "agent-1" });
		}
		const claude =seen.find((input) => input.executionId === "exec-claude-token");
		const codex = seen.find((input) => input.executionId === "exec-codex-token");
		assert.deepEqual(claude?.registry, { apiUrl: world.settings.api.baseUrl, token: "afk_fake_token-1", runId: "run-of-exec-claude-token" });
		assert.equal(codex?.registry, undefined, "a Codex run has no per-call hook, so no token");
		assert.deepEqual(world.api.tokenRequests, ["exec-claude-token"], "the token was asked for the Claude run only");
		// A repeated start finds the run there and mints nothing: the token the live run's hook holds stays valid.
		await acts.StartAgentExecution({ contractVersion: V, executionId: "exec-claude-token", worktreePath: worktrees.get("exec-claude-token")!, role: "implement", agentId: "agent-1" });
		assert.deepEqual(world.api.tokenRequests, ["exec-claude-token"]);
	});

	test("an unknown check is not_run,a worktree kept with unpublished work is reported as kept", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-kept";
		const { acts, worktreePath } = await run(world, id, [{ out: "x\n" }], []);
		assert.deepEqual(await acts.RunAutomatedChecks({ contractVersion: V, executionId: id, checkId: "nothing" }), { checkId: "nothing", status: "not_run", exitCode: null, logRef: `${id}/checks/nothing` });
		const machine = world.machine({ gitOps: Object.assign(Object.create(world.git) as typeof world.git, { cleanup: async () => ({ status: "kept" as const }) }) });
		const kept = createMachineActivities(machine.deps);
		assert.deepEqual(await kept.CleanupWorkspace({ contractVersion: V, worktreePath }), { status: "kept", reason: "unpublishedChanges" });
	});
});

describe("env-allowlist: no secret of the worker's environment reaches an agent or a check", () => {
	const hostile = { ...process.env, ANTHROPIC_API_KEY: CANARY.token, CLAUDE_CODE_OAUTH_TOKEN: CANARY.key, TELEGRAM_HUB_TOKEN: CANARY.git, WORKER_GIT_PASSWORD: CANARY.git, AF_CERT: CANARY.certificate };

	test("the agent and the check see the allowlisted names only", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t, { env: hostile });
		const id = "exec-env";
		const { acts } = await run(world, id);
		await acts.CollectResults({ contractVersion: V, executionId: id });
		await acts.RunAutomatedChecks({ contractVersion: V, executionId: id, checkId: "unit" });

		const stdout = await readFile(world.machine().deps.open(id).folder.outputPath("stdout"), "utf8");
		const agentNames = JSON.parse(stdout.trim().split("\n")[0] as string) as string[];
		const checkEnv = JSON.parse((await readFile(join(world.factoryRoot, "worker", "checks", id, "unit.log"), "utf8")).trim().split("\n")[0] as string) as Record<string, string>;
		for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "TELEGRAM_HUB_TOKEN", "WORKER_GIT_PASSWORD", "AF_CERT"]) {
			assert.ok(!agentNames.includes(name), `the agent does not see ${name}`);
			assert.ok(!(name in checkEnv), `the check does not see ${name}`);
		}
		assert.ok(agentNames.some((name) => name.toUpperCase() === "PATH"), "the agent has its PATH");
		assert.ok(Object.keys(checkEnv).some((name) => name.toUpperCase() === "PATH"), "the check has its PATH");
		assert.equal(checkEnv.CI, "1");
	});
});

describe("secret-canary: a secret of the credential store is in no sink of the worker", () => {
	test("files, stored answers, the ledger, outputs and thrown errors never hold the canaries", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t, { env: { ...process.env, ANTHROPIC_API_KEY: CANARY.token, AF_CERT: CANARY.certificate } });
		const id = "exec-canary";
		const { acts, worktreePath } = await run(world, id);
		const outputs: unknown[] = [];
		outputs.push(await acts.CollectResults({ contractVersion: V, executionId: id }));
		outputs.push(await acts.UploadResults({ contractVersion: V, executionId: id, fileHash: id }));
		outputs.push(await acts.RunAutomatedChecks({ contractVersion: V, executionId: id, checkId: "unit" }));
		outputs.push(await acts.PublishArtifacts({ contractVersion: V, branch: `task/${id}`, target: "main" }));
		outputs.push(await acts.CleanupWorkspace({ contractVersion: V, worktreePath }));
		const errors: string[] = [];
		world.api.failBrief = true;
		for (const call of [() => acts.RunAutomatedChecks({ contractVersion: V, executionId: id, checkId: "other" }), () => acts.StartAgentExecution({ contractVersion: V, executionId: "none", worktreePath, role: "implement", agentId: "x" })]) {
			await call().catch((error: unknown) => errors.push(error instanceof Error ? `${error.message} ${error.stack ?? ""}` : String(error)));
		}
		const sinks = `${await everyFileText(world.root.path)}\n${JSON.stringify(outputs)}\n${errors.join("\n")}\n${world.git.events.join("\n")}\n${JSON.stringify(world.api.uploads.map((upload) => upload.upload.metadata))}`;
		for (const [name, value] of Object.entries(CANARY)) assert.ok(!sinks.includes(value), `${name} appears in a sink of the worker`);
		assert.equal(world.api.uploads.every((upload) => !upload.upload.bytes.toString("utf8").includes(CANARY.token)), true, "no upload carries a secret");
	});

	test("a known secret printed into a log is cut out before upload, on the worker, and the run is not blocked", { timeout: 120_000 }, async (t) => {
		const envSecret = "env-service-secret-4c9e21";
		const world = await makeWorld(t, { env: { ...process.env, MY_SERVICE_TOKEN: envSecret } });
		const id = "exec-canary-log";
		const { machine, acts } = await run(world, id);
		const folder = machine.deps.open(id).folder;
		const printed = [...Object.values(CANARY), envSecret];
		await writeFile(folder.outputPath("stdout"), `agent log\n${printed.map((value) => `value ${value}`).join("\n")}\nend\n`);
		const uploaded = await acts.UploadResults({ contractVersion: V, executionId: id, fileHash: id });
		assert.deepEqual(uploaded, { uploadedHash: id }, "the upload is not refused and the run goes on");
		const sent = world.api.uploads.map((upload) => upload.upload.bytes.toString("utf8")).join("\n");
		for (const value of printed) assert.ok(!sent.includes(value), `${value} reached the upload in the clear`);
		const stdout = world.api.uploads.find((upload) => (upload.upload.metadata as { name: string }).name === "stdout.log")!.upload;
		assert.equal(stdout.bytes.toString("utf8"), `agent log\n${printed.map(() => "value [redacted]").join("\n")}\nend\n`, "masked, not dropped");
		assert.equal(stdout.checksum, `sha256-${createHash("sha256").update(stdout.bytes).digest("hex")}`, "the checksum is that of the redacted bytes");
	});

	test("the API client sends the token in the Authorization header only, and no error text carries it", async () => {
		const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
		const answer = (status: number, body: unknown = {}): Response => new Response(JSON.stringify(body), { status });
		let mode: "ok" | "outage" | "refused" | "unreachable" = "ok";
		const api = createWorkerApi({
			baseUrl: "http://api.invalid",
			token: async () => CANARY.token,
			fetch: async (url, init) => {
				seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? "") });
				if (mode === "unreachable") throw new Error("connect ECONNREFUSED api.invalid");
				if (mode === "outage") return answer(503);
				if (mode === "refused") return answer(403, { detail: "no" });
				return answer(200, { worker_id: "w1", status: "online", contract_range: { min: "3", max: "4" }, server_time: "2030-01-01T00:00:00.000Z", token_expires_at: null });
			},
		});
		assert.equal((await api.register({ machineId: "m1", name: "n", platform: "windows", capabilities: {}, version: "v" })).workerId, "w1");
		assert.equal((await api.heartbeat("w1", ["r1"])).serverTime.toISOString(), "2030-01-01T00:00:00.000Z");
		for (const next of ["outage", "refused", "unreachable"] as const) {
			mode = next;
			const error = await api.heartbeat("w1", []).then(() => null, (e: unknown) => e as Error);
			assert.ok(error !== null && !error.message.includes(CANARY.token), `${next}: ${error?.message}`);
			assert.ok(next === "refused" ? error.name === "WorkerApiRefused" : error instanceof ActivityError && error.kind === (next === "outage" ? "ApiUnavailable" : "NetworkError"), `${next}: ${error.name}`);
		}
		for (const call of seen) {
			assert.equal(call.headers.Authorization, `Bearer ${CANARY.token}`);
			assert.equal(call.headers["X-Factory-Contract"], String(CONTRACT_VERSION));
			assert.ok(!call.url.includes(CANARY.token) && !call.body.includes(CANARY.token));
		}
		assert.equal(seen[0]?.headers["Idempotency-Key"], "register:m1", "a repeat of the registration is the same request");
		assert.equal(redact(`oops ${CANARY.key} oops`, [CANARY.key]), "oops [redacted] oops");
	});

	test("the API client asks the registry-token route with a bare POST and reads the answer strictly", async () => {
		const seen: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
		let body: unknown = { token_id: "t1", run_id: "run-1", secret: "afk_000000000000_secret-value", expires_at: "2030-01-01T00:11:00.000Z" };
		const api = createWorkerApi({
			baseUrl: "http://api.invalid/",
			token: async () => CANARY.token,
			fetch: async (url, init) => {
				seen.push({ url: String(url), method: String(init?.method), headers: { ...(init?.headers as Record<string, string>) }, body: init?.body });
				return new Response(JSON.stringify(body), { status: 201 });
			},
		});
		const token = await api.runToken("exec/1");
		assert.deepEqual(token, { runId: "run-1", token: "afk_000000000000_secret-value", expiresAt: new Date("2030-01-01T00:11:00.000Z") });
		assert.equal(seen[0]?.url, "http://api.invalid/runs/exec%2F1/registry-token");
		assert.equal(seen[0]?.method, "POST");
		assert.equal(seen[0]?.body, undefined, "no body");
		assert.equal(seen[0]?.headers["Idempotency-Key"], undefined, "a repeat must make a new token, so no key");
		for (const broken of [{ run_id: "run-1", secret: "s" }, { run_id: "run-1", secret: "s", expires_at: "not a date" }, { run_id: "run-1", expires_at: "2030-01-01T00:00:00.000Z" }, { secret: "s", expires_at: "2030-01-01T00:00:00.000Z" }, []]) {
			body = broken;
			const error = await api.runToken("exec-1").then(() => null, (e: unknown) => e as Error);
			assert.ok(error instanceof ActivityError && error.kind === "ApiUnavailable", JSON.stringify(broken));
		}
	});
});
