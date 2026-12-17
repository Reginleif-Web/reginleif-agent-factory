// The composition of the acceptance run, shared by the real acceptance driver (main.ts: real Claude, real GitHub, one paid run) and by the
// end-to-end lifecycle test (tests/e2e-lifecycle.test.ts: fake agents, a local bare remote, a fake pull request port). Both seed the
// same records, start the same real Control Worker process and call the same API the same way, so a wiring gap (a capability written
// under one key and read under another, an id of one kind used as another, a role with no workspace) shows in the free test, not only in
// the paid run.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawnHidden as spawn } from "../../process-hygiene/hidden-process.ts";
import { READY_LINE, STOP_MESSAGE } from "../../control/main.ts";
import { type CallDeadline, withDeadline } from "../../lib/http-deadline.ts";
import { DEFAULT_CALL_TIMEOUT_MS } from "../../worker/client.ts";
import { seedBase, type CheckSpec, type SeededBase } from "../seed.ts";
import type { MeasureStack } from "../stack.ts";

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");
const jsonb = (value: unknown): string => JSON.stringify(value);

/** The measured values of the report, as the Control Worker's start check needs them (the table of docs/reports/act-measurement.md). */
export const reportSettings = (releaseDir: string): Record<string, unknown> => {
	const text = readFileSync(join(releaseDir, "docs", "reports", "act-measurement.md"), "utf8");
	const out: Record<string, unknown> = {};
	for (const line of text.split(/\r?\n/u)) {
		const match = /^\| `([A-Za-z][\w.]*)` \| `([^`]*)` \| (measured|derived|owner) \|/u.exec(line);
		if (match === null) continue;
		const raw = match[2] as string;
		out[match[1] as string] = /^-?\d+(\.\d+)?$/u.test(raw) ? Number(raw) : raw;
	}
	return out;
};

export interface SeedOptions {
	readonly releaseDir: string;
	readonly repositoryUrl: string;
	readonly checks: readonly CheckSpec[];
	readonly model: string;
	readonly artifactsRoot: string;
	readonly platform: string;
	/** Rights the owner granted (registry `permission` records), the shape of `registry_records.right`. */
	readonly rights: readonly unknown[];
	readonly settingsSource: string;
	/** Explicit settings of a fake-agent bench; never substitutes for pending live measurements by default. */
	readonly settingsOverrides?: Readonly<Record<string, unknown>>;
}

export const acceptanceSettings = (options: Pick<SeedOptions, "releaseDir" | "model" | "artifactsRoot" | "settingsOverrides">): Record<string, unknown> => ({
	...reportSettings(options.releaseDir), ...options.settingsOverrides,
	"chiefEngineer.model": options.model, "artifacts.root": options.artifactsRoot,
});

export interface Seeded {
	readonly base: SeededBase;
	readonly ownerToken: string;
	readonly standinAgentId: string;
	readonly settingKeys: readonly string[];
}

/**
 * What `raf factory install --server` and the owner would have made: the owner and its API token, the machine's worker row, the project with its
 * repository and checks, the execution policy (a version is immutable, so the tool list the routing filter reads comes as version 2), the
 * implementer agent (provider `claude`) and a second provider's agent (`codex`: planner and reviewer, D20), the owner's permission records, and
 * the measured settings of docs/reports/act-measurement.md.
 */
export const seedAcceptance = async (stack: MeasureStack, options: SeedOptions): Promise<Seeded> => {
	const sql = stack.admin;
	const base = await seedBase(sql, { repositoryUrl: options.repositoryUrl, checks: options.checks, model: options.model, maxRunSeconds: 900 });
	const ownerSecret = randomBytes(24).toString("base64url");
	const ownerPrefix = randomBytes(6).toString("hex");
	await sql`INSERT INTO api_tokens (id, role, owner_id, worker_id, session_ref, prefix, token_hash) VALUES (${randomUUID()}, 'owner', ${base.ownerId}, ${null}, ${null}, ${ownerPrefix}, ${sha(ownerSecret)})`;
	await sql`UPDATE agents SET adapter_type = 'claude', enabled = true, concurrency_limit = 2, capabilities = ${jsonb({ verified: ["code"], tools: ["read", "edit", "shell"], needsNetwork: false, platforms: [options.platform], cost: 1, roles: ["implementer"] })}::text::jsonb WHERE id = ${base.agentId}`;
	await sql`INSERT INTO execution_policies (id, project_id, version, allowed_commands, allowed_directories, allowed_repositories, network, git_operations, confirmation_required, allowed_tools, max_run_seconds, created_by)
		VALUES (${randomUUID()}, ${base.projectId}, 2, '{}', '{}', '{}', '{}', '{}', '{}', ARRAY['read','edit','shell'], 900, ${base.ownerId})`;
	const standinAgentId = randomUUID();
	await sql`INSERT INTO agents (id, name, provider, adapter_type, capabilities, enabled, concurrency_limit, configuration) VALUES (${standinAgentId}, 'stand-in second provider', 'codex', 'codex', ${jsonb({ verified: ["review"], tools: ["read"], needsNetwork: false, platforms: [options.platform], cost: 2, roles: ["planner", "reviewer"] })}::text::jsonb, true, 2, ${jsonb({ model: "standin", gateBlocked: false })}::text::jsonb)`;
	for (const right of options.rights) {
		const id = randomUUID();
		await sql`INSERT INTO registry_records(id,kind,authority,source,status,scope_type,project_id,machine_id,reuse,"right") VALUES (${id},'permission','owner','owner_button','draft','global',${null},${null},'standing',${jsonb(right)}::text::jsonb)`;
		await sql`UPDATE registry_records SET status='active' WHERE id=${id}`;
	}
	const settings = acceptanceSettings(options);
	for (const [key, value] of Object.entries(settings)) await sql`INSERT INTO settings (key, value, source) VALUES (${key}, ${jsonb(value)}::text::jsonb, ${options.settingsSource}) ON CONFLICT (key) DO UPDATE SET value = excluded.value, source = excluded.source`;
	mkdirSync(options.artifactsRoot, { recursive: true });
	return { base, ownerToken: `afk_${ownerPrefix}_${ownerSecret}`, standinAgentId, settingKeys: Object.keys(settings) };
};

/** One call of the API the way a client makes it: the owner's token, a fresh Idempotency-Key (every mutation needs one). */
export const apiCall = async (stack: MeasureStack, token: string, method: string, path: string, body?: unknown, deadline?: CallDeadline): Promise<{ status: number; json: any }> => {
	// The limit of a worker's call at its default heartbeat (worker/client.ts): the stack's API answers in the time the worker would wait for it, or the acceptance run fails.
	const { status, text } = await withDeadline(deadline, DEFAULT_CALL_TIMEOUT_MS, `${method} ${path}`, async (signal) => {
		const response = await fetch(`${stack.apiBase}${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `accept-${randomUUID()}` },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal,
		});
		return { status: response.status, text: await response.text() };
	});
	let json: unknown = null;
	try { json = JSON.parse(text); } catch { json = text; }
	return { status, json };
};

/**
 * Creates the task so that its PLANNER runs on the stand-in second provider and only its implementer on the real one. Routing ranks by cost and
 * filters no role (control/routing.ts), so the planner would take the same agent the implementer takes; the owner's switch for that is an agent's
 * `enabled`: the implementer's agent is off while the planner is selected and on again as soon as the planner's run row exists (the selection is
 * made before that row, and the implementer is selected only after the plan is done).
 */
export const createTaskPlannedOnStandin = async (stack: MeasureStack, seeded: Pick<Seeded, "ownerToken" | "base">, body: Record<string, unknown>): Promise<{ status: number; json: any; taskId: string | null }> => {
	await stack.admin`UPDATE agents SET enabled = false WHERE id = ${seeded.base.agentId}`;
	let created: { status: number; json: any };
	try {
		created = await apiCall(stack, seeded.ownerToken, "POST", "/tasks", body);
		const taskId = created.status === 201 ? ((created.json as { id?: string; task?: { id: string } }).id ?? (created.json as { task: { id: string } }).task.id) : null;
		if (taskId === null) return { ...created, taskId };
		const deadline = Date.now() + 60_000;
		while ((await stack.admin`SELECT 1 FROM task_runs WHERE task_id = ${taskId} AND role = 'planner'`).length === 0) {
			if (Date.now() > deadline) throw new Error("the planner was not selected within a minute");
			await new Promise<void>((done) => setTimeout(done, 100));
		}
		return { ...created, taskId };
	} finally {
		await stack.admin`UPDATE agents SET enabled = true WHERE id = ${seeded.base.agentId}`;
	}
};

export interface ControlProcess {
	readonly pid: number | undefined;
	stop(): Promise<void>;
}

/** The real Control Worker process (control/main.ts) against the stack; its output goes to `<logDir>/control.*.log`. Ends by the supervisor's IPC message. */
export const startControlWorker = async (stack: MeasureStack, options: { factoryRoot: string; releaseDir: string; logDir: string }): Promise<ControlProcess> => {
	const child = spawn(process.execPath, [join(options.releaseDir, "factory", "control", "main.ts"), "--factory-root", options.factoryRoot, "--release-dir", options.releaseDir], {
		env: { ...process.env, AF_SECRETS_DIR: stack.info.secretsDir, AF_PG_PORT: String(stack.info.port), AF_TEMPORAL_PORT: String(stack.temporalPort), AF_TEMPORAL_NAMESPACE: stack.namespace },
		stdio: ["ignore", "pipe", "pipe", "ipc"],
		windowsHide: true,
	});
	let output = "";
	child.stderr?.on("data", (chunk) => { output += chunk; appendFileSync(join(options.logDir, "control.stderr.log"), chunk); });
	const exited = new Promise<void>((done) => child.once("exit", () => done()));
	await new Promise<void>((done, fail) => {
		createInterface({ input: child.stdout! }).on("line", (line) => { appendFileSync(join(options.logDir, "control.stdout.log"), `${line}\n`); if (line.includes(READY_LINE)) done(); });
		void exited.then(() => fail(new Error(`the Control Worker ended before it was ready: ${output}`)));
	});
	return { pid: child.pid, stop: async () => { if (child.exitCode !== null) return; child.send(STOP_MESSAGE); await exited; } };
};

/** The task the acceptance run creates through the API (title, requirements and two criteria; the plan covers the first). */
export const acceptanceTaskBody = (projectId: string, requirements: string): Record<string, unknown> => ({
	project_id: projectId,
	title: "Add multiply to calc.js",
	description: "A tiny change to the seed module, for the phase 4 acceptance run.",
	priority: 5,
	requirements,
	acceptance_criteria: [{ id: "c1", text: "calc.js exports multiply(a, b) returning a * b" }, { id: "c2", text: "calc.test.js has a passing test for multiply" }],
	constraints: {},
	depends_on: [],
});
