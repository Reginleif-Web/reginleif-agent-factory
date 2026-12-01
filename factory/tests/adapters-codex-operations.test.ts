// One test per operation of the AgentAdapter interface for the Codex adapter, plus the two rules of the owner it enforces
// (one Codex job at a time, private repositories only), driven through an in-memory `codex-run.py` and test programs. No real
// `codex` or `codex-run.py` is started. The mapping of the seven statuses is in adapters-codex-outcomes.test.ts, the real
// script in adapters-codex-contract.test.ts.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { AGENT_ADAPTER_OPERATIONS, AdapterError, usageMetrics } from "../adapters/api.ts";
import { BUSY_PREFIX } from "../adapters/codex/adapter.ts";
import { CodexRunError } from "../adapters/codex/client.ts";
import { finalMessage, goodReport, makeWorld, startInput, threadEvent, turnEvent, WRITE_RIGHT, type CodexWorld } from "./adapters-codex-helpers.ts";

const withWorld = async (run: (world: CodexWorld) => Promise<void>, overrides: Parameters<typeof makeWorld>[0] = {}): Promise<void> => {
	const world = await makeWorld(overrides);
	try {
		await run(world);
	} finally {
		await world.dispose();
	}
};

const rejectsWith = async (promise: Promise<unknown>, code: string, message?: RegExp): Promise<void> => {
	await assert.rejects(promise, (error: unknown) => error instanceof AdapterError && error.code === code && (message === undefined || message.test(error.message)));
};

test("the adapter has the nine operations of the interface, and each is a function", async () => {
	await withWorld(async (world) => {
		assert.equal(AGENT_ADAPTER_OPERATIONS.length, 9);
		for (const name of AGENT_ADAPTER_OPERATIONS) assert.equal(typeof world.adapter[name], "function", name);
	});
});

test("getCapabilities: verified only when the environment checks passed; a declared but unchecked capability is unverified", async () => {
	await withWorld(async (world) => {
		const good = await world.adapter.getCapabilities();
		assert.ok(good.verified.includes("reviewer") && good.verified.includes("cancel"));
		assert.deepEqual(good.unverified, []);
		assert.equal(good.usage, "estimated");
		assert.equal(good.resume, false);
		assert.deepEqual([...good.roles].sort(), ["implementer", "planner", "reviewer"]);

		world.jobs.facts = { ...world.jobs.facts, account: { allowed: false, reason: "REFUSED: codex is not allowed on cswap account 2" } };
		const refused = await world.adapter.getCapabilities();
		assert.deepEqual(refused.verified, []);
		assert.ok(refused.unverified.includes("reviewer"));
		assert.deepEqual([...refused.roles].sort(), ["implementer", "planner", "reviewer"], "declared stays declared");

		world.jobs.facts = { ...world.jobs.facts, account: { allowed: true, reason: "" } };
		world.jobs.checkFails = new CodexRunError("unreachable", "python is missing");
		const unreachable = await world.adapter.getCapabilities();
		assert.deepEqual(unreachable.verified, [], "a supervisor that does not answer is unverified");
	});
});

test("validateEnvironment: a named check per item, in a fixed order, and it changes nothing", async () => {
	await withWorld(async (world) => {
		const before = await fs.readdir(world.settings.executionsRoot);
		const checks = await world.adapter.validateEnvironment({ model: "terra:high", repositoryPath: world.worktree });
		assert.deepEqual(
			checks.map((check) => check.name),
			["codex.executable", "codex.supervisor", "codex.jobs-folder", "codex.identity", "codex.account", "codex.model", "codex.repository-private", "common.git", "common.disk", "common.clock", "common.repository"],
		);
		assert.deepEqual(checks.map((check) => check.status), Array(11).fill("pass"));
		assert.deepEqual(await fs.readdir(world.settings.executionsRoot), before, "no folder or file was created");
		assert.equal(world.stores.size, 0);
		assert.deepEqual(world.jobs.calls, ["check"], "only the read-only question of the supervisor was asked");
		assert.deepEqual(world.commands.calls, ["git --version"]);
		assert.equal(world.jobs.startInputs.length, 0);

		const bare = await world.adapter.validateEnvironment();
		assert.equal(bare.find((check) => check.name === "codex.model")?.status, "unknown");
		assert.equal(bare.find((check) => check.name === "codex.repository-private")?.status, "unknown");
	});
});

test("validateEnvironment: each failure is its own named check", async () => {
	await withWorld(async (world) => {
		const status = async (name: string, model = "terra:high"): Promise<string | undefined> => (await world.adapter.validateEnvironment({ model, repositoryPath: world.worktree })).find((check) => check.name === name)?.status;
		await world.take(world.settings.codexPath);
		assert.equal(await status("codex.executable"), "fail");
		world.jobs.facts = { ...world.jobs.facts, jobs_dir_writable: false };
		assert.equal(await status("codex.jobs-folder"), "fail");
		world.jobs.facts = { ...world.jobs.facts, jobs_dir_writable: true, jobs_dir: path.join(world.root, "elsewhere") };
		assert.equal(await status("codex.jobs-folder"), "fail", "the supervisor's jobs folder must be the one of the settings");
		world.jobs.facts = { ...world.jobs.facts, jobs_dir: world.jobsDir, identity_readable: false };
		assert.equal(await status("codex.identity"), "fail");
		world.jobs.facts = { ...world.jobs.facts, identity_readable: true };
		assert.equal(await status("codex.model", "sol:high"), "fail", "a line the profile does not allow");
		assert.equal(await status("codex.model", "terra:xhigh"), "fail", "an effort above high needs the owner's consent");
		assert.equal(await status("codex.model", "astra"), "fail");
		assert.equal(await status("codex.model", "luna:xhigh"), "pass", "the free line runs at any effort the model supports");
		world.jobs.facts = { ...world.jobs.facts, models: { ...world.jobs.facts.models, terra: null } };
		assert.equal(await status("codex.model"), "fail", "a model the supervisor cannot resolve");
		world.jobs.checkFails = new CodexRunError("version", "interface version 2");
		assert.equal(await status("codex.supervisor"), "fail");
		world.jobs.checkFails = new CodexRunError("error", "disk error");
		assert.equal(await status("codex.supervisor"), "unknown");
	});
});

test("start: the files and the intent are written first, then the job is started by the supervisor, and the job id is kept", async () => {
	await withWorld(async (world) => {
		const result = await world.adapter.start(startInput(world));
		assert.match(result.launchId, /^20260110-120000-\d{4}$/u);
		assert.equal(world.store("exec-1").launchId, result.launchId);
		assert.deepEqual(world.jobs.filesAtStart[0], ["exec-1/prompt.md", "exec-1/run.json"], "the intent exists before the job is started");

		const input = world.jobs.startInputs[0];
		assert.ok(input);
		assert.deepEqual(input, { line: "terra", effort: "high", promptFile: path.join(world.store("exec-1").dir, "codex", "prompt.md"), cwd: world.worktree, readOnly: false, runSeconds: 3600, tag: "exec-1" });
		assert.ok(!("approved" in input), "the adapter never gives the owner's consent");

		const files = path.join(world.store("exec-1").dir, "codex");
		const prompt = await fs.readFile(path.join(files, "prompt.md"), "utf8");
		assert.match(prompt, /doubles a number/u);
		assert.match(prompt, /workspace-write sandbox/u);
		assert.match(prompt, /```json/u);
		assert.match(prompt, /status block/u);
		const record = JSON.parse(await fs.readFile(path.join(files, "run.json"), "utf8")) as { role: string; agentId: string; sandbox: string; line: string; effort: string };
		assert.deepEqual([record.role, record.agentId, record.sandbox, record.line, record.effort], ["implement", "agent-1", "workspace-write", "terra", "high"]);
		assert.deepEqual(result.profileRights.map((right) => right.target), ["workspace-write"]);
		assert.deepEqual(result.droppedRights, []);
	});
});

test("start: the sandbox is the one the profile chose; a read-only role is never given a writing one", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world, { executionId: "exec-1", role: "review", rights: [WRITE_RIGHT, { action: "tool", target: "Bash", conditions: null }, { action: "sandbox", target: "workspace-write", conditions: { once: true } }] }));
		assert.equal(world.jobs.startInputs[0]?.readOnly, true);
		const record = JSON.parse(await fs.readFile(path.join(world.store("exec-1").dir, "codex", "run.json"), "utf8")) as { droppedRights: { reason: string }[] };
		assert.equal(record.droppedRights.length, 3, "above the ceiling, not a sandbox right, single-use: all dropped with a reason");
		for (const dropped of record.droppedRights) assert.ok(dropped.reason.length > 0);
		await world.jobs.finish("20260110-120000-0001", { status: "done" });
		await world.adapter.start(startInput(world, { executionId: "exec-2", rights: [] }));
		assert.equal(world.jobs.startInputs[1]?.readOnly, true, "an implementer with no sandbox right is read-only: least privilege");
		await world.jobs.finish("20260110-120000-0002", { status: "done" });
		await world.adapter.start(startInput(world, { executionId: "exec-3", rights: [WRITE_RIGHT] }));
		assert.equal(world.jobs.startInputs[2]?.readOnly, false);
	});
});

test("start: a second call with the same executionId never starts a second job, even when it races the first", async () => {
	await withWorld(async (world) => {
		let release!: () => void;
		world.jobs.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = world.adapter.start(startInput(world));
		const second = world.adapter.start(startInput(world));
		await new Promise((resolve) => setImmediate(resolve));
		release();
		const [a, b] = await Promise.all([first, second]);
		assert.equal(a.launchId, b.launchId);
		assert.equal(world.jobs.startInputs.length, 1);
		const third = await world.adapter.start(startInput(world));
		assert.equal(third.launchId, a.launchId);
		assert.deepEqual(third.profileRights, a.profileRights, "the profile rights come from the stored record");
		assert.equal(world.jobs.startInputs.length, 1);
	});
});

test("start: a crash after the job was started but before its id was kept finds the job by its tag, not a second start", async () => {
	await withWorld(async (world) => {
		const first = await world.adapter.start(startInput(world));
		world.store("exec-1").launchId = null;
		const again = await world.adapter.start(startInput(world));
		assert.equal(again.launchId, first.launchId);
		assert.equal(world.jobs.startInputs.length, 1);
		assert.equal(world.store("exec-1").launchId, first.launchId);
	});
});

test("start: a start that failed leaves the intent, and the retry starts once", async () => {
	await withWorld(async (world) => {
		world.jobs.startFails = new CodexRunError("error", "supervisor did not answer");
		await rejectsWith(world.adapter.start(startInput(world)), "EnvironmentFailed", /could not start the job/u);
		assert.equal(world.store("exec-1").launchId, null);
		const record = await fs.readFile(path.join(world.store("exec-1").dir, "codex", "run.json"), "utf8");
		assert.match(record, /"role": "implement"/u);
		world.jobs.startFails = null;
		await world.adapter.start(startInput(world));
		assert.equal(world.jobs.startInputs.length, 2);
		assert.equal(world.jobs.jobs.size, 1);
		world.jobs.startFails = new CodexRunError("refused", "REFUSED: not on this account");
		await world.jobs.finish("20260110-120000-0001", { status: "done" });
		await rejectsWith(world.adapter.start(startInput(world, { executionId: "exec-2" })), "PermissionDenied");
	});
});

test("start refuses a repository that is not known to be private, and writes and starts nothing", async () => {
	await withWorld(async (world) => {
		world.visibility.answer = { visibility: "public", detail: "owner/repo is public" };
		await rejectsWith(world.adapter.start(startInput(world)), "PermissionDenied", /private repositories only/u);
		world.visibility.answer = { visibility: "unknown", detail: "the visibility of owner/repo could not be read" };
		await rejectsWith(world.adapter.start(startInput(world)), "EnvironmentFailed", /codex\.repository-private \(unknown/u);
		assert.equal(world.jobs.startInputs.length, 0);
		assert.equal(world.jobs.jobs.size, 0);
		assert.deepEqual(await fs.readdir(world.settings.executionsRoot), [], "not even the intent was written");
		assert.deepEqual(world.visibility.asked, [world.worktree, world.worktree], "the worktree of the run is what was asked about");

		world.visibility.answer = { visibility: "private", detail: "owner/repo" };
		await world.adapter.start(startInput(world));
		assert.equal(world.jobs.startInputs.length, 1);
	});
});

test("start allows one Codex job at a time: a second start is refused while any job has not ended, whoever started it", async () => {
	await withWorld(async (world) => {
		const first = await world.adapter.start(startInput(world));
		await rejectsWith(world.adapter.start(startInput(world, { executionId: "exec-2" })), "EnvironmentFailed", new RegExp(`^${BUSY_PREFIX}.*${first.launchId}`, "u"));
		assert.equal(world.jobs.startInputs.length, 1);
		await assert.rejects(fs.readdir(path.join(world.store("exec-2").dir, "codex")), "the refused run left no files");

		await world.jobs.finish(first.launchId, { status: "done" });
		const second = await world.adapter.start(startInput(world, { executionId: "exec-2" }));
		assert.notEqual(second.launchId, first.launchId);

		await world.jobs.finish(second.launchId, { status: "done" });
		await world.jobs.addForeign("interactive-1", { status: "running", recorded_status: "running" });
		await rejectsWith(world.adapter.start(startInput(world, { executionId: "exec-3" })), "EnvironmentFailed", /codex busy:.*interactive-1/u);
		world.jobs.jobs.delete("interactive-1");

		world.jobs.unreadable = ["broken-job"];
		await rejectsWith(world.adapter.start(startInput(world, { executionId: "exec-3" })), "Unclear", /cannot be read/u);
		world.jobs.unreadable = [];
		await world.adapter.start(startInput(world, { executionId: "exec-3" }));
	});
});

test("start allows one Codex job at a time even when two starts race each other", async () => {
	await withWorld(async (world) => {
		let release!: () => void;
		world.jobs.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const a = world.adapter.start(startInput(world, { executionId: "exec-a" }));
		const b = world.adapter.start(startInput(world, { executionId: "exec-b" }));
		const settled = Promise.allSettled([a, b]);
		await new Promise((resolve) => setImmediate(resolve));
		release();
		const [ra, rb] = await settled;
		assert.deepEqual([ra.status, rb.status].sort(), ["fulfilled", "rejected"]);
		assert.equal(world.jobs.startInputs.length, 1);
		const rejected = ra.status === "rejected" ? ra.reason : rb.status === "rejected" ? rb.reason : null;
		assert.ok(rejected instanceof AdapterError && rejected.message.startsWith(BUSY_PREFIX));
	});
});

test("start: bad input is refused before anything is written", async () => {
	await withWorld(async (world) => {
		await rejectsWith(world.adapter.start(startInput(world, { executionId: "../escape" })), "BadInput");
		await rejectsWith(world.adapter.start(startInput(world, { model: "astra" })), "BadInput");
		await rejectsWith(world.adapter.start(startInput(world, { model: "terra:xhigh" })), "BadInput", /consent/u);
		await rejectsWith(world.adapter.start(startInput(world, { model: "gpt-6" })), "BadInput");
		await rejectsWith(world.adapter.start(startInput(world, { worktreePath: "relative/path" })), "BadInput");
		await rejectsWith(world.adapter.start(startInput(world, { prompt: "" })), "BadInput");
		await rejectsWith(world.adapter.start(startInput(world, { worktreePath: path.join(world.settings.executionsRoot, "exec-9", "work") })), "PermissionDenied", /protected folder/u);
		await rejectsWith(world.adapter.start(startInput(world, { worktreePath: path.join(world.jobsDir, "job-x") })), "PermissionDenied");
		await rejectsWith(world.adapter.start(startInput(world, { worktreePath: path.join(world.root, "home", ".codex", "x") })), "PermissionDenied");
		assert.equal(world.jobs.startInputs.length, 0);
		assert.deepEqual(await fs.readdir(world.settings.executionsRoot), []);
	});
});

test("start: an account that the allowlist refuses is a permission refusal", async () => {
	await withWorld(async (world) => {
		world.jobs.facts = { ...world.jobs.facts, account: { allowed: false, reason: "REFUSED: codex is not allowed on cswap account 2" } };
		await rejectsWith(world.adapter.start(startInput(world)), "PermissionDenied", /account/u);
		assert.equal(world.jobs.startInputs.length, 0);
	});
});

test("attach: the five outcomes of the recovery table", async () => {
	await withWorld(async (world) => {
		assert.equal(await world.adapter.attach("exec-1"), "start", "nothing was ever written");
		const { launchId } = await world.adapter.start(startInput(world));
		assert.equal(await world.adapter.attach("exec-1"), "attach");
		world.jobs.setRunning(launchId);
		assert.equal(await world.adapter.attach("exec-1"), "attach");
		await world.jobs.finish(launchId, { status: "done", report: "STATUS: done" });
		assert.equal(await world.adapter.attach("exec-1"), "collect");
		await world.jobs.finish(launchId, { status: "blocked", error: "supervisor process died", lost: true });
		assert.equal(await world.adapter.attach("exec-1"), "died", "a supervisor found dead");
		await world.jobs.finish(launchId, { status: "done", report: "STATUS: done", lost: true });
		assert.equal(await world.adapter.attach("exec-1"), "collect", "a dead supervisor that left a valid report");

		world.jobs.statusFails = new CodexRunError("state_unreadable", "state unreadable");
		assert.equal(await world.adapter.attach("exec-1"), "unclear");
		world.jobs.statusFails = null;
		world.jobs.jobs.delete(launchId);
		assert.equal(await world.adapter.attach("exec-1"), "unclear", "a job id that names no job is not a missing start");

		world.store("exec-2");
		await fs.mkdir(path.join(world.store("exec-2").dir, "codex"), { recursive: true });
		await fs.writeFile(path.join(world.store("exec-2").dir, "codex", "run.json"), JSON.stringify({ role: "implement", model: "terra:high" }));
		assert.equal(await world.adapter.attach("exec-2"), "start", "an intent without a job: the start did not happen");
		world.jobs.listFails = new CodexRunError("unreachable", "no python");
		assert.equal(await world.adapter.attach("exec-2"), "unclear");
	});
});

test("getStatus: the state of the job, the usage from its events, the output size and time", async () => {
	await withWorld(async (world) => {
		await rejectsWith(world.adapter.getStatus("exec-1"), "BadInput");
		const { launchId } = await world.adapter.start(startInput(world));
		let status = await world.adapter.getStatus("exec-1");
		assert.equal(status.state, "starting");
		assert.equal(status.outputBytes, 0);
		assert.equal(status.lastOutputAt, null);

		world.jobs.setRunning(launchId);
		const events = threadEvent + turnEvent(1000, 200) + turnEvent(500, 100) + '{"type":"item.completed"';
		await world.jobs.finish(launchId, { status: "running", events });
		status = await world.adapter.getStatus("exec-1");
		assert.equal(status.state, "running");
		assert.equal(status.outputBytes, Buffer.byteLength(events));
		assert.ok(status.lastOutputAt !== null);
		assert.equal(status.usage.provider, "openai");
		assert.equal(status.usage.model, "gpt-6.1-terra");
		assert.equal(status.usage.source, "estimated");
		assert.equal(status.usage.tokensIn, 1500);
		assert.equal(status.usage.tokensOut, 300);
		assert.ok(Math.abs((status.usage.costEstimate ?? 0) - (1500 * 2 + 300 * 10) / 1_000_000) < 1e-12);
		assert.equal(status.usage.priceTableVersion, "prices-1");
		assert.deepEqual(usageMetrics(status.usage), { tokens_in: 1500, tokens_out: 300, cost_estimate: status.usage.costEstimate });
		assert.equal(status.usage.wallSeconds, 590, "from the job's own times");

		await world.jobs.finish(launchId, { status: "done", events, report: "STATUS: done" });
		assert.equal((await world.adapter.getStatus("exec-1")).state, "exited");
		await world.jobs.finish(launchId, { status: "blocked", error: "supervisor process died", lost: true });
		assert.equal((await world.adapter.getStatus("exec-1")).state, "lost");
	});
});

test("getStatus: a job with no events leaves the token and cost keys out, never zero", async () => {
	await withWorld(async (world) => {
		await world.adapter.start(startInput(world));
		const status = await world.adapter.getStatus("exec-1");
		assert.deepEqual(usageMetrics(status.usage), {});
	}, { prices: null });
});

test("streamOutput: chunks from a byte offset, so a retry resumes and never repeats", async () => {
	await withWorld(async (world) => {
		const { launchId } = await world.adapter.start(startInput(world));
		assert.deepEqual(await world.adapter.streamOutput("exec-1", 0), { chunks: [], nextOffset: 0 });
		const events = threadEvent + turnEvent(1, 2);
		await world.jobs.finish(launchId, { status: "running", events });
		const first = await world.adapter.streamOutput("exec-1", 0);
		assert.equal(first.chunks.map((chunk) => chunk.text).join(""), events);
		assert.equal(first.nextOffset, Buffer.byteLength(events));
		assert.deepEqual(await world.adapter.streamOutput("exec-1", first.nextOffset), { chunks: [], nextOffset: first.nextOffset });
		const more = event3();
		await fs.appendFile(path.join(world.jobsDir, launchId, "events.jsonl"), more);
		const second = await world.adapter.streamOutput("exec-1", first.nextOffset);
		assert.equal(second.chunks[0]?.offset, first.nextOffset);
		assert.equal(second.chunks[0]?.text, more);
		await rejectsWith(world.adapter.streamOutput("exec-1", 99_999), "BadInput");
		await rejectsWith(world.adapter.streamOutput("exec-1", -1), "BadInput");
		await rejectsWith(world.adapter.streamOutput("exec-1", 1.5), "BadInput");
	});
});

const event3 = (): string => `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "héllo €" } })}\n`;

test("streamOutput: a character cut by the end of a running job's file waits for its rest, and a finished job's is sent as it is", async () => {
	await withWorld(async (world) => {
		const { launchId } = await world.adapter.start(startInput(world));
		const bytes = Buffer.from("€", "utf8"); // three bytes
		const file = path.join(world.jobsDir, launchId, "events.jsonl");
		await world.jobs.finish(launchId, { status: "running", events: "ab" });
		await fs.appendFile(file, bytes.subarray(0, 2));
		assert.deepEqual(await world.adapter.streamOutput("exec-1", 0), { chunks: [{ offset: 0, text: "ab" }], nextOffset: 2 });
		assert.deepEqual(await world.adapter.streamOutput("exec-1", 2), { chunks: [], nextOffset: 2 });
		await fs.appendFile(file, bytes.subarray(2));
		assert.equal((await world.adapter.streamOutput("exec-1", 2)).chunks[0]?.text, "€");
		await world.jobs.finish(launchId, { status: "done", report: "STATUS: done" });
		await fs.appendFile(file, bytes.subarray(0, 2));
		assert.equal((await world.adapter.streamOutput("exec-1", 5)).nextOffset, 7);
	});
});

test("streamOutput: a job folder outside the jobs folder is never read", async () => {
	await withWorld(async (world) => {
		const { launchId } = await world.adapter.start(startInput(world));
		const view = world.jobs.jobs.get(launchId);
		assert.ok(view);
		world.jobs.jobs.set(launchId, { ...view, job_dir: path.join(world.root, "elsewhere", launchId) });
		await rejectsWith(world.adapter.streamOutput("exec-1", 0), "Unclear", /outside the jobs folder/u);
		await rejectsWith(world.adapter.getStatus("exec-1"), "Unclear");
	});
});

test("cancel: idempotent, asks the supervisor to stop by identity, and says whether the end is confirmed", async () => {
	await withWorld(async (world) => {
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true }, "nothing runs");
		const { launchId } = await world.adapter.start(startInput(world));
		world.jobs.setRunning(launchId);
		world.jobs.cancelConfirms = false;
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: false });
		world.jobs.cancelConfirms = true;
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true });
		assert.deepEqual(world.jobs.cancels, [launchId, launchId]);
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: true }, "a repeat after the end");
		assert.equal(world.jobs.cancels.length, 2, "the end is known, so the supervisor is not asked again");
	});
});

test("cancel: a finished job whose process still lives is not confirmed; an unreadable answer is not confirmed either", async () => {
	await withWorld(async (world) => {
		const { launchId } = await world.adapter.start(startInput(world));
		await world.jobs.finish(launchId, { status: "blocked", error: "supervisor process died", lost: true });
		const view = world.jobs.jobs.get(launchId);
		assert.ok(view);
		world.jobs.jobs.set(launchId, { ...view, codex: { ...view.codex, alive: true } });
		world.jobs.cancelConfirms = false;
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: false });
		world.jobs.statusFails = new CodexRunError("state_unreadable", "unreadable");
		assert.deepEqual(await world.adapter.cancel("exec-1"), { endConfirmed: false });
	});
});

test("collectResult: refuses a job that is still alive, and returns the typed outcome and the usage of a finished one", async () => {
	await withWorld(async (world) => {
		await rejectsWith(world.adapter.collectResult("exec-1"), "Unclear", /run record/u);
		const { launchId } = await world.adapter.start(startInput(world));
		await rejectsWith(world.adapter.collectResult("exec-1"), "BadInput", /still alive/u);
		const events = threadEvent + turnEvent(2000, 400);
		await world.jobs.finish(launchId, { status: "done", events, report: finalMessage(goodReport) });
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "collected");
		assert.equal(collected.usage.tokensIn, 2000);
		assert.equal(collected.usage.endedAt !== null, true);
		world.jobs.jobs.delete(launchId);
		await rejectsWith(world.adapter.collectResult("exec-1"), "Unclear", /gone/u);
	});
});

test("cleanup: refuses a live job, then removes the job folder and the adapter's own folder, and never the worktree", async () => {
	await withWorld(async (world) => {
		const { launchId } = await world.adapter.start(startInput(world));
		await rejectsWith(world.adapter.cleanup("exec-1"), "BadInput", /cancel it/u);
		await world.jobs.finish(launchId, { status: "done", report: finalMessage(goodReport) });
		const marker = path.join(world.worktree, "keep.txt");
		await fs.writeFile(marker, "mine");
		await fs.writeFile(path.join(world.store("exec-1").dir, "agent.json"), "{}");
		await world.adapter.cleanup("exec-1");
		assert.deepEqual(world.jobs.cleanups, [launchId]);
		assert.equal(await fs.stat(path.join(world.jobsDir, launchId)).then(() => true, () => false), false);
		assert.equal(await fs.stat(path.join(world.store("exec-1").dir, "codex")).then(() => true, () => false), false);
		assert.equal(await fs.readFile(marker, "utf8"), "mine");
		assert.equal(await fs.readFile(path.join(world.store("exec-1").dir, "agent.json"), "utf8"), "{}", "the runner's own files are not ours");
		await world.adapter.cleanup("exec-1");

		world.jobs.cleanupFails = new CodexRunError("busy", "the supervisor is still exiting");
		const second = await world.adapter.start(startInput(world, { executionId: "exec-2" }));
		await world.jobs.finish(second.launchId, { status: "done", report: "STATUS: done" });
		await rejectsWith(world.adapter.cleanup("exec-2"), "EnvironmentFailed", /still exiting/u);
	});
});
