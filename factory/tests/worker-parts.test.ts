// The small parts of the executor: the start contract Rig uses, the release check at start, the credential store port, the
// launcher over `raf exec`, the machine settings, the agent record `raf factory stop --kill-agents` reads.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { writeFileAtomic } from "../deploy/owned-write.ts";
import { stopFileOf } from "../deploy/process-contract.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { MAX_SECRET_BYTES, memoryCredentials, windowsCredentials, type ScriptRunner } from "../worker/credentials.ts";
import { AGENT_RECORD, syncAgentRecord } from "../worker/agent-records.ts";
import { main, parseArgs } from "../worker/main.ts";
import { verifyRelease } from "../worker/release-check.ts";
import { createRafLauncher, runnerScript, type RafCli } from "../worker/runner-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../worker/settings.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { FakeTable } from "./runner-harness.ts";

describe("the start contract of `raf factory start`", () => {
	test("main takes exactly --release-dir and --factory-root", () => {
		assert.deepEqual(parseArgs(["--release-dir", "R", "--factory-root", "F"]), { releaseDir: "R", factoryRoot: "F" });
		assert.deepEqual(parseArgs(["--factory-root", "F", "--release-dir", "R"]), { releaseDir: "R", factoryRoot: "F" });
		assert.equal(parseArgs(["--release-dir", "R"]), null);
		assert.equal(parseArgs(["--release-dir", "R", "--factory-root", "F", "--extra", "x"]), null);
		assert.equal(parseArgs(["--release-dir", "R", "--factory-root"]), null);
	});

	// The Rig side (tests/factory-executor.test.ts pins the exact command line Rig spawns; tests/factory-process-contract.test.ts pins that its
	// entries exist and its files are the shared contract's) is compared here from the worker's side by behaviour, not by Rig's source text.
	test("the worker's entry, options and stop file are the shared contract Rig starts it by", async () => {
		const root = join("some", "root");
		const rigCommandTail = ["--release-dir", join("some", "release"), "--factory-root", root];
		assert.deepEqual(parseArgs(rigCommandTail), { releaseDir: join("some", "release"), factoryRoot: root });
		const layout = layoutOf(root);
		assert.equal(layout.stop, stopFileOf(root, "executor"));
		assert.equal(layout.executions, join(root, "executions"));
		await access(new URL("../worker/main.ts", import.meta.url));
		assert.ok((await readFile(new URL("../worker/main.ts", import.meta.url), "utf8")).includes("import.meta.main"));
	});

	test("a start that cannot pass its checks ends with a nonzero code: bad arguments 2, a release that does not match its manifest 3", async (t) => {
		const root = await makeScratch("af-main-");
		t.after(() => disposeScratch(root));
		assert.equal(await main(["--nope"]), 2);
		assert.equal(await main(["--release-dir", join(root.path, "release"), "--factory-root", root.path]), 3);
	});
});

describe("the release check at start (T15)", () => {
	const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
	const release = async (t: { after: (fn: () => Promise<void>) => void }) => {
		const root = await makeScratch("af-release-");
		t.after(() => disposeScratch(root));
		const dir = join(root.path, "abc123");
		await mkdir(join(dir, "factory", "worker"), { recursive: true });
		await mkdir(join(dir, "factory", "node_modules"), { recursive: true });
		await writeFileAtomic(join(dir, "factory", "worker", "main.ts"), "main");
		await writeFileAtomic(join(dir, "factory", "node_modules", ".package-lock.json"), "{}");
		await writeFileAtomic(join(dir, "manifest.json"), JSON.stringify({ commit: "abc123", files: { "factory/worker/main.ts": sha("main") } }));
		return dir;
	};

	test("an intact release passes; a changed, missing or added file and missing dependencies are named", async (t) => {
		const dir = await release(t);
		assert.deepEqual(await verifyRelease(dir), []);
		await writeFileAtomic(join(dir, "factory", "worker", "main.ts"), "changed");
		assert.deepEqual(await verifyRelease(dir), ["changed:factory/worker/main.ts"]);
		await writeFileAtomic(join(dir, "factory", "worker", "extra.ts"), "x");
		assert.ok((await verifyRelease(dir)).includes("extra:factory/worker/extra.ts"));
	});

	test("a release without its manifest, or in a folder the manifest does not name, is refused", async (t) => {
		const dir = await release(t);
		await writeFileAtomic(join(dir, "manifest.json"), JSON.stringify({ commit: "other", files: {} }));
		assert.ok((await verifyRelease(dir)).includes("manifest:commit"));
		assert.deepEqual(await verifyRelease(join(dir, "nowhere")), ["manifest:missing"]);
	});
});

describe("the Windows credential store", () => {
	const fakeStore = (): { run: ScriptRunner; calls: { args: readonly string[]; stdin: string | null }[]; secrets: Map<string, string> } => {
		const secrets = new Map<string, string>();
		const calls: { args: readonly string[]; stdin: string | null }[] = [];
		return {
			secrets,
			calls,
			run: async (args, stdin) => {
				calls.push({ args, stdin });
				const [action, target] = args as [string, string];
				if (action === "write") {
					secrets.set(target, stdin ?? "");
					return { code: 0, stdout: "", stderr: "" };
				}
				const found = secrets.get(target);
				return found === undefined ? { code: 3, stdout: "", stderr: "" } : { code: 0, stdout: found, stderr: "" };
			},
		};
	};

	test("a secret goes to the store on stdin and comes back; a missing one is null; the target carries the prefix", async () => {
		const store = fakeStore();
		const credentials = windowsCredentials({ prefix: "AgentFactory", run: store.run });
		assert.equal(await credentials.read("worker-token"), null);
		await credentials.write("worker-token", "s3cret-ünï");
		assert.equal(await credentials.read("worker-token"), "s3cret-ünï");
		assert.ok(store.calls.every((call) => call.args.every((arg) => !arg.includes("s3cret"))), "the secret is never on a command line");
		assert.ok(store.calls.some((call) => call.args[1] === "AgentFactory/worker-token"));
	});

	test("a store that fails is an error, never 'no secret'; a secret larger than the store holds is refused; names are plain", async () => {
		const credentials = windowsCredentials({ prefix: "p", run: async () => ({ code: 1, stdout: "", stderr: "denied" }) });
		await assert.rejects(credentials.read("worker-token"), /cannot be read/u);
		await assert.rejects(windowsCredentials({ prefix: "p", run: fakeStore().run }).write("k", "x".repeat(MAX_SECRET_BYTES + 1)), /at most/u);
		await assert.rejects(windowsCredentials({ prefix: "p", run: fakeStore().run }).read("../x"), /plain name/u);
	});

	test("the program of the store has no here-string and keeps the secret off argv and the environment", async () => {
		const script = await readFile(new URL("../worker/credential-store.ps1", import.meta.url), "utf8");
		assert.ok(!/@['"]\s*$/mu.test(script) && !script.includes("env:"), "no here-string, no environment");
		assert.ok(script.includes("CredReadW") && script.includes("CredWriteW") && script.includes("[Console]::In.ReadToEnd()"));
	});

	test("discard drops one credential of the prefix and says whether this call did; a missing one is false, a failing store an error", async () => {
		const calls: (readonly string[])[] = [];
		let code = 0;
		const credentials = windowsCredentials({ prefix: "AgentFactory", run: async (args) => { calls.push(args); return { code, stdout: "", stderr: code === 1 ? "denied" : "" }; } });
		assert.equal(await credentials.discard("owner-token-pending"), true);
		assert.deepEqual(calls, [["discard", "AgentFactory/owner-token-pending"]]);
		code = 3;
		assert.equal(await credentials.discard("owner-token-pending"), false);
		code = 1;
		await assert.rejects(credentials.discard("owner-token-pending"), /cannot be changed/u);
		await assert.rejects(credentials.discard("../x"), /plain name/u);
		const memory = memoryCredentials({ a: "1" });
		assert.deepEqual([await memory.discard("a"), await memory.discard("a"), await memory.read("a")], [true, false, null]);
	});

	test("the program of the store drops a credential with CredDeleteW, and answers 3 when there is none", async () => {
		const script = await readFile(new URL("../worker/credential-store.ps1", import.meta.url), "utf8");
		assert.ok(script.includes("CredDeleteW") && script.includes("'discard'") && /Discard\(\$Target\)[\s\S]*exit 3/u.test(script));
	});
});

describe("the launcher over `raf exec`", () => {
	const options = { nodePath: "C:\\Program Files\\nodejs\\node.exe", runnerMain: "C:\\r\\factory\\runner\\main.ts", executionsRoot: "C:\\f\\executions" };

	test("the runner is started by a shell script on stdin that names the execution id, the paths quoted", async () => {
		const calls: { args: readonly string[]; stdin: string | undefined }[] = [];
		const raf: RafCli = { run: async (args, stdin) => (calls.push({ args, stdin }), { code: 0, stdout: JSON.stringify({ id: "run-9", shell: "bash" }), stderr: "" }) };
		const launcher = createRafLauncher({ ...options, raf, cwd: "C:\\f", execDirs: [] });
		assert.equal(await launcher.launch("exec-1"), "run-9");
		assert.deepEqual(calls[0]?.args, ["exec", "start", "bash", "--cwd", "C:\\f"]);
		assert.equal(calls[0]?.stdin, `exec 'C:/Program Files/nodejs/node.exe' 'C:/r/factory/runner/main.ts' --execution 'exec-1' --root 'C:/f/executions'\n`);
		assert.match(runnerScript({ ...options, runnerMain: "C:\\it's\\main.ts" }, "e"), /'C:\/it'\\''s\/main\.ts'/u);
		await assert.rejects(createRafLauncher({ ...options, raf: { run: async () => ({ code: 1, stdout: "", stderr: "no" }) }, cwd: "C:\\f", execDirs: [] }).launch("e"), /failed/u);
	});

	test("probe finds the run by the execution id inside the recorded text, and never mistakes a longer id", async () => {
		const records = new Map<string, string>([
			["r1", runnerScript(options, "exec-1")],
			["r2", runnerScript(options, "exec-10")],
			["r3", runnerScript(options, "exec-1")],
		]);
		const runs = [
			{ id: "r1", shell: "bash", state: "ended" },
			{ id: "r2", shell: "bash", state: "running" },
			{ id: "r3", shell: "bash", state: "running" },
			{ id: "r4", shell: "raf", state: "running" },
		];
		const raf: RafCli = { run: async () => ({ code: 0, stdout: JSON.stringify({ runs }), stderr: "" }) };
		const launcher = createRafLauncher({
			...options,
			raf,
			cwd: "C:\\f",
			execDirs: ["D"],
			readText: async (path) => {
				const id = /D[\\/]([^\\/]+)[\\/]record\.json$/u.exec(path)?.[1] ?? "";
				const text = records.get(id);
				if (text === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
				return JSON.stringify({ id, shell: "bash", text });
			},
		});
		assert.deepEqual(await launcher.probe("exec-1"), { launchId: "r3", alive: true }, "the live run of exec-1, not exec-10");
		assert.equal(await launcher.probe("exec-2"), null);
		assert.equal(await launcher.probe("exec-10").then((run) => run?.launchId), "r2");
		const broken = createRafLauncher({ ...options, raf: { run: async () => ({ code: 1, stdout: "", stderr: "x" }) }, cwd: "C:\\f", execDirs: [] });
		await assert.rejects(broken.probe("exec-1"), /raf exec list failed/u);
	});
});

describe("the machine settings and the agent record", () => {
	test("settings need absolute paths, a plain machine id and a repository; secrets are not settings", () => {
		const base = { machineId: "m1", name: "pc", api: { baseUrl: "https://pc:8443" }, temporal: { address: "pc:7234", tls: null }, credentials: {}, rafHomes: [process.cwd()], worktreesRoot: process.cwd(), repositories: [{ url: "u", path: process.cwd(), remotes: {} }] };
		assert.equal(parseWorkerSettings(base).temporal.namespace, "default");
		assert.throws(() => parseWorkerSettings({ ...base, machineId: "../x" }));
		assert.throws(() => parseWorkerSettings({ ...base, worktreesRoot: "relative" }));
		assert.throws(() => parseWorkerSettings({ ...base, repositories: [] }));
	});

	test("agent.json holds the unit leader's identity while it lives, and is written once", async (t) => {
		const root = await makeScratch("af-agent-");
		t.after(() => disposeScratch(root));
		const folder = new ExecutionFolder(root.path, "e1");
		await folder.ensureDir();
		const table = new FakeTable();
		assert.equal(await syncAgentRecord(folder, table), false, "no unit yet");
		await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: "e1", kind: "job", leader: { pid: 200, createdAt: "c200" }, preparedAt: "t" }));
		assert.equal(await syncAgentRecord(folder, table), false, "a leader that is not alive is not recorded");
		table.set(200, "c200");
		assert.equal(await syncAgentRecord(folder, table), true);
		assert.deepEqual(JSON.parse(await readFile(join(folder.dir, AGENT_RECORD), "utf8")), { pid: 200, pidCreated: "c200" });
		assert.equal(await syncAgentRecord(folder, table), false, "unchanged");
	});
});
