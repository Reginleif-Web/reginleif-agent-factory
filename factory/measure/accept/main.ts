// The phase 4 acceptance driver, part 1. THIS STARTS A REAL, PAID CLAUDE RUN (one, model haiku); only the lead starts it, never a test.
//   node measure/accept/main.ts --root <dir> --repo-url <https url> --repo-clone <dir> [--no-kill]
// It brings up ONE disposable stack (PostgreSQL, Temporal, the API; measure/stack.ts), the real Control Worker process, and the real executor
// process (executor-main.ts), seeds what `raf factory install --server` and the owner would have made (an owner token, the machine, the
// project, the agents, the permission records, the measured settings of docs/reports/act-measurement.md), creates ONE task through the API
// with the owner token, kills the executor by pid while the Claude agent works, starts it again, lets the task run to the owner's approval,
// approves it, and writes the evidence to `<root>/evidence.json`. Everything it starts is closed by pid at the end.
import { execFileSyncHidden as execFileSync } from "../../process-hygiene/hidden-process.ts";

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
import { spawnHidden as spawn } from "../../process-hygiene/hidden-process.ts";
import { acceptanceTaskBody, apiCall, createTaskPlannedOnStandin, seedAcceptance, startControlWorker, type ControlProcess } from "./compose.ts";
import { powershellRunner, windowsCredentials, CREDENTIAL_API_TOKEN, gitCredentialName } from "../../worker/credentials.ts";
import { layoutOf } from "../../worker/settings.ts";

import { startMeasureStack, type MeasureStack } from "../stack.ts";

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const ROOT = resolve(arg("--root") ?? "");
const REPO_URL = arg("--repo-url") as string;
const REPO_CLONE = resolve(arg("--repo-clone") ?? "");
if (arg("--root") === undefined || REPO_URL === undefined || arg("--repo-clone") === undefined) throw new Error("usage: --root <dir> --repo-url <url> --repo-clone <dir>");
const RELEASE_DIR = fileURLToPath(new URL("../../..", import.meta.url));
const CREDENTIAL_PREFIX = "AfAcceptP4";
const CREDENTIAL_SCRIPT = join(RELEASE_DIR, "factory", "worker", "credential-store.ps1");
const OWNER_LOGIN = "Mikhail-Litvinov";
const factoryRoot = join(ROOT, "factory-root");
const layout = layoutOf(factoryRoot);
const scriptsDir = join(ROOT, "scripts");
const logPath = join(ROOT, "driver.log");
for (const dir of [ROOT, factoryRoot, layout.executions, scriptsDir, join(ROOT, "worktrees")]) mkdirSync(dir, { recursive: true });

const stamp = (): string => new Date().toISOString();
const note = (event: string, fields: Record<string, unknown> = {}): void => {
	const line = JSON.stringify({ at: stamp(), event, ...fields });
	appendFileSync(logPath, `${line}\n`);
	console.log(line);
};
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const visibleWindows = (): number => {
	try {
		const out = execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter \"Name='OpenConsole.exe'\" | Where-Object { $_.CommandLine -match 'Embedding' } | Measure-Object).Count"], { encoding: "utf8", windowsHide: true });
		return Number.parseInt(out.trim(), 10);
	} catch { return -1; }
};
const BASELINE_WINDOWS = visibleWindows();
const guardWindows = (): void => {
	const now = visibleWindows();
	if (now > BASELINE_WINDOWS + 3) throw new Error(`visible windows grew from ${BASELINE_WINDOWS} to ${now}: aborting`);
};

const api = apiCall;
const startControl = (stack: MeasureStack): Promise<ControlProcess> => startControlWorker(stack, { factoryRoot, releaseDir: RELEASE_DIR, logDir: ROOT });

const executorConfigFile = join(ROOT, "executor.json");
let executor: ReturnType<typeof spawn> | undefined;
const startExecutor = (): number | undefined => {
	const stderr = join(ROOT, "executor.stderr.log");
	executor = spawn(process.execPath, [join(RELEASE_DIR, "factory", "measure", "accept", "executor-main.ts"), executorConfigFile], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
	executor.stderr?.on("data", (chunk) => appendFileSync(stderr, chunk));
	return executor.pid;
};
const stopExecutor = async (): Promise<void> => {
	const running = executor;
	if (running === undefined || running.exitCode !== null) return;
	const exited = new Promise<void>((done) => running.once("exit", () => done()));
	running.send("stop");
	await Promise.race([exited, sleep(30_000)]);
	if (running.exitCode === null && running.pid !== undefined) try { process.kill(running.pid); } catch { /* gone */ }
};

const claudeExecutionsOf = (): string[] => (existsSync(layout.executions) ? readdirSync(layout.executions).filter((id) => existsSync(join(layout.executions, id, "claude"))) : []);

const main = async (): Promise<void> => {
	const credentials = windowsCredentials({ prefix: CREDENTIAL_PREFIX, run: powershellRunner(CREDENTIAL_SCRIPT) });
	let stack: MeasureStack | undefined;
	let control: Awaited<ReturnType<typeof startControl>> | undefined;
	const evidence: Record<string, unknown> = { startedAt: stamp(), baselineWindows: BASELINE_WINDOWS };
	try {
		note("stack-starting");
		stack = await startMeasureStack("af-accept-p4");
		note("stack-up", { postgresPort: stack.info.port, temporalPort: stack.temporalPort, apiBase: stack.apiBase, project: stack.info.project });
		const sql = stack.admin;

		// --- what the install and the owner would have made (compose.ts: the same seed the end-to-end test runs) ---
		const checks = [{ checkId: "unit", command: process.execPath.replaceAll("\\", "/"), args: ["--test"], timeoutSeconds: 120 }];
		const rights = [
			{ action: "tool", target: "Edit", conditions: {} },
			{ action: "tool", target: "Write", conditions: {} },
			{ action: "tool", target: "Bash", conditions: { commands: ["git status", "git diff", "git add", "git commit", "git log", "node --test"] } },
		];
		const { base, ownerToken, standinAgentId: standinId, settingKeys } = await seedAcceptance(stack, {
			releaseDir: RELEASE_DIR, repositoryUrl: REPO_URL, checks, model: "haiku", artifactsRoot: join(ROOT, "artifacts"), platform: "windows", rights, settingsSource: "accept:docs/reports/act-measurement.md",
		});
		note("seeded", { settingKeys: settingKeys.length, ownerId: base.ownerId, workerId: base.workerId, projectId: base.projectId, claudeAgent: base.agentId, standinAgent: standinId });

		// --- the machine: worker.json, the credential store ---
		const workerJson = {
			machineId: "accept-m1", name: "accept machine", platform: "windows",
			api: { baseUrl: stack.apiBase },
			temporal: { address: `127.0.0.1:${stack.temporalPort}`, namespace: stack.namespace, tls: null },
			credentials: { prefix: CREDENTIAL_PREFIX, scriptPath: CREDENTIAL_SCRIPT.replaceAll("\\", "/") },
			rafHomes: ["C:/Users/Mikhail/.raf"],
			nodePath: process.execPath.replaceAll("\\", "/"),
			worktreesRoot: join(ROOT, "worktrees").replaceAll("\\", "/"),
			ghPath: "C:/Program Files/GitHub CLI/gh.exe",
			repositories: [{ url: REPO_URL, path: REPO_CLONE.replaceAll("\\", "/"), remotes: { origin: REPO_URL }, defaultTarget: "origin" }],
			claude: {
				claudePath: "C:/Users/Mikhail/.local/bin/claude.exe",
				rigPath: join(ROOT, "..", "bin", "raf.exe").replaceAll("\\", "/"),
				gitPath: "C:/Program Files/Git/cmd/git.exe",
				allowedAccounts: ["akrand.mac@gmail.com"],
				allowedModels: ["haiku"],
				protectedPaths: ["C:/Users/Mikhail/.claude", "C:/Users/Mikhail/.raf", "C:/Users/Mikhail/.agent-rig"],
			},
			codex: null,
		};
		writeFileSync(layout.settings, JSON.stringify(workerJson, null, 2));
		writeFileSync(executorConfigFile, JSON.stringify({ settings: workerJson, factoryRoot, releaseDir: RELEASE_DIR, scriptsDir, version: "accept" }));
		await credentials.write(CREDENTIAL_API_TOKEN, base.workerToken);
		const ghToken = execFileSync("gh", ["auth", "token"], { encoding: "utf8", windowsHide: true }).trim();
		await credentials.write(gitCredentialName("github.com"), JSON.stringify({ username: OWNER_LOGIN, secret: ghToken }));
		note("credentials-stored", { prefix: CREDENTIAL_PREFIX });

		// --- the server processes and the executor ---
		control = await startControl(stack);
		note("control-ready", { pid: control.pid });
		const firstPid = startExecutor();
		note("executor-started", { pid: firstPid });
		const registered = async (): Promise<boolean> => (await sql`SELECT 1 FROM workers WHERE id = ${base.workerId} AND status = 'online'`).length > 0;
		for (let i = 0; i < 60 && !(await registered()); i++) await sleep(1000);
		if (!(await registered())) throw new Error(`the executor did not register: ${existsSync(join(ROOT, "executor.stderr.log")) ? readFileSync(join(ROOT, "executor.stderr.log"), "utf8") : "no stderr"}`);
		const workerRow = (await sql`SELECT capabilities FROM workers WHERE id = ${base.workerId}`)[0];
		note("executor-registered", { capabilities: workerRow?.capabilities });
		evidence.workerCapabilities = workerRow?.capabilities;

		// --- the task, through the API, with the owner token ---
		// The planner runs on the stand-in second provider, so that the paid Claude run is the implementer's only (compose.ts).
		const created = await createTaskPlannedOnStandin(stack, { ownerToken, base }, acceptanceTaskBody(base.projectId, "Add a function multiply(a, b) to calc.js that returns a * b, and export it next to add. Add a test for it to calc.test.js in the same style as the existing test. Edit only those two files. Do not run any command; only edit the files, then finish with your final answer."));
		note("task-created", { status: created.status, body: created.json });
		if (created.status !== 201) throw new Error(`POST /tasks answered ${created.status}`);
		const taskId = created.taskId as string;
		evidence.taskId = taskId;

		// --- watch until the agent works, kill the executor, start it again ---
		let status = "";
		let lastStatus = "";
		let killed = false;
		const deadline = Date.now() + 25 * 60_000;
		let approved = false;
		while (Date.now() < deadline) {
			guardWindows();
			if (existsSync(join(ROOT, "driver.stop"))) { note("driver-stop-file"); break; }
			status =String((await sql`SELECT status FROM tasks WHERE id = ${taskId}`)[0]?.status);
			if (status !== lastStatus) { note("task-status", { status }); lastStatus = status; }
			if (["FAILED", "CANCELLED", "BLOCKED", "ACCEPTED"].includes(status)) {
				const events = await sql`SELECT event_type, payload FROM task_events WHERE task_id = ${taskId} ORDER BY created_at DESC LIMIT 6`;
				if (status !== "ACCEPTED") { note("task-ended-early", { status, events }); break; }
			}
			if (!killed && status === "RUNNING") {
				// Only the implementer's run is the paid Claude run; the stand-in planner's and reviewer's folders must never trigger the kill.
					const implementers = new Set((await sql`SELECT execution_id FROM task_runs WHERE task_id = ${taskId} AND role = 'implementer'`).map((row) => String(row.execution_id)));
					for (const id of claudeExecutionsOf().filter((entry) => implementers.has(entry))) {
					const out = join(layout.executions, id, "stdout.log");
					if (existsSync(out) && statSync(out).size > 2000 && readFileSync(out, "utf8").includes('"type":"assistant"')) {
						const pid = executor?.pid;
						const unit = existsSync(join(layout.executions, id, "unit.json")) ? readFileSync(join(layout.executions, id, "unit.json"), "utf8") : null;
						note("executor-kill", { executionId: id, executorPid: pid, stdoutBytes: statSync(out).size, unit });
						evidence.kill = { at: stamp(), executionId: id, executorPid: pid, stdoutBytes: statSync(out).size, unit };
						if (pid !== undefined) process.kill(pid);
						await sleep(3000);
						const next = startExecutor();
						note("executor-restarted", { pid: next });
						(evidence.kill as Record<string, unknown>).restartedPid = next;
						killed = true;
						break;
					}
				}
			}
			if (status === "AWAITING_APPROVAL" && !approved) {
				const revision = (await sql`SELECT current_revision FROM tasks WHERE id = ${taskId}`)[0]?.current_revision ?? 1;
				const answer = await api(stack, ownerToken, "POST", `/tasks/${taskId}/approve`, { revision_number: revision, comment: "acceptance run: approved" });
				note("task-approve", { status: answer.status, body: answer.json });
				approved = true;
			}
			if (status === "ACCEPTED") {
				const published = await sql`SELECT payload FROM task_events WHERE task_id = ${taskId} AND event_type LIKE '%published%'`;
				if (published.length > 0) { note("published", { payload: published[0]?.payload }); break; }
			}
			await sleep(2000);
		}
		evidence.finalStatus = status;
		evidence.killed = killed;

		// --- the evidence ---
		evidence.events = await sql`SELECT event_type, actor_type, created_at, payload FROM task_events WHERE task_id = ${taskId} ORDER BY created_at, id`;
		evidence.runs = await sql`SELECT id, role, status, execution_id, attempt_number, worker_id, started_at, finished_at, error_code FROM task_runs WHERE task_id = ${taskId} ORDER BY created_at`;
		evidence.artifacts = await sql`SELECT id, run_id, artifact_type, storage_key, checksum, size::text AS size, upload_state, created_at FROM task_artifacts WHERE task_id = ${taskId} ORDER BY created_at`;
		evidence.workspaces = await sql`SELECT * FROM workspaces WHERE task_id = ${taskId}`;
		evidence.finishedAt = stamp();
		writeFileSync(join(ROOT, "evidence.json"), JSON.stringify(evidence, null, 2));
		note("evidence-written", { file: join(ROOT, "evidence.json"), finalStatus: status });
	} catch (error) {
		note("driver-failed", { error: error instanceof Error ? error.stack : String(error) });
		evidence.error = error instanceof Error ? error.message : String(error);
		writeFileSync(join(ROOT, "evidence.json"), JSON.stringify(evidence, null, 2));
		process.exitCode = 1;
	} finally {
		await stopExecutor().catch(() => undefined);
		await control?.stop().catch(() => undefined);
		for (const name of [CREDENTIAL_API_TOKEN, gitCredentialName("github.com")]) await credentials.discard(name).catch(() => undefined);
		await stack?.dispose().catch((error) => note("dispose-failed", { error: String(error) }));
		note("closed", { windows: visibleWindows() });
	}
};

await main();
process.exit(process.exitCode ?? 0);
