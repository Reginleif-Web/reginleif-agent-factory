// The Codex adapter (agent-adapters.md; modules.md Phase 4, `F/adapters/codex/`): the supervisor `codex-run.py` and its job
// folder (`~/.claude/codex-jobs/<job>/`), driven through the script's versioned JSON interface. The adapter builds nothing of
// the `codex` command line and never writes the job folder; the factory owns the attempts, so a job is started with the
// script's factory switch (no restarts of its own, the run limit as its orphan limit).
//
// What the adapter cannot do (fixed limits of the provider, agent-adapters.md): report usage as a stable schema (the events are
// unversioned, so every figure is `estimated`); see a usage limit before it hits (the `limit` status is reactive); give a running
// job a right by message (the sandbox is a snapshot, profile.ts). Two rules of the owner are enforced here, in `start`: one
// Codex job at a time (the login file must not be shared by concurrent jobs; routing knows the rule as a limit of the machine,
// adapters/machine-exclusive.ts) and private repositories only.
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
	AdapterError,
	RUN_ROLES,
	StartInputSchema,
	type AdapterCapabilities,
	type AgentAdapter,
	type AttachOutcome,
	type CancelResult,
	type Clock,
	type CollectedRun,
	type CommandRunner,
	type EnvironmentCheck,
	type Right,
	type RunRole,
	type RunState,
	type RunStatus,
	type StartInput,
	type StartResult,
	type StreamedOutput,
	type UsageReport,
} from "../api.ts";
import { completeUtf8Length } from "../claude/adapter.ts";
import { isInside } from "../claude/permission.ts";
import { OwnedFolder } from "../../deploy/owned-write.ts";
import { commonChecks } from "../common-checks.ts";
import type { ExecutionStore } from "../runner-boundary.ts";
import { CodexRunError, type CheckFacts, type CodexRunClient, type JobView } from "./client.ts";
import { summarizeEvents, type EventSummary } from "./events.ts";
import { codexFiles, parseModel, taskDocument } from "./launch.ts";
import { mapJobOutcome } from "./outcome.ts";
import { buildCodexProfile, type SandboxMode } from "./profile.ts";
import type { RepositoryVisibility } from "./repository.ts";
import type { CodexSettings } from "./settings.ts";

export const CHECK_EXECUTABLE = "codex.executable";
export const CHECK_SUPERVISOR = "codex.supervisor";
export const CHECK_JOBS = "codex.jobs-folder";
export const CHECK_IDENTITY = "codex.identity";
export const CHECK_ACCOUNT = "codex.account";
export const CHECK_MODEL = "codex.model";
export const CHECK_PRIVATE = "codex.repository-private";

/** Usage is `estimated` until the events are verified in a live run (agent-adapters.md, Usage metrics); then this becomes "reported". */
export const USAGE_SOURCE = "estimated" as const;

/** The message of the refusal of a second job; the worker's retry logic names the cause by it. */
export const BUSY_PREFIX = "codex busy:";

/** The refusal of a start while another Codex job has not ended: the one place that says it (the adapter, and the fake of a test that stands for it). */
export const busyRefusal = (names: readonly string[]): AdapterError =>
	new AdapterError("Busy", `${BUSY_PREFIX} one Codex job at a time, and ${names.slice(0, 3).join(", ")} ${names.length === 1 ? "has" : "have"} not ended`);

const STREAM_CHUNK_BYTES = 1 << 20;
/** Usage needs the whole event file; a job that wrote more than this is reported without usage, not guessed at. */
const MAX_EVENTS_BYTES = 64 << 20;
const MAX_REPORT_BYTES = 1 << 20;

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** The part of the execution folder the Codex adapter uses: its place, and the job id as launch id. */
export type CodexExecutionStore = Pick<ExecutionStore, "dir" | "readLaunchId" | "writeLaunchId">;

export interface CodexAdapterDeps {
	readonly settings: CodexSettings;
	readonly openFolder: (executionId: string) => CodexExecutionStore;
	readonly client: CodexRunClient;
	readonly visibility: RepositoryVisibility;
	readonly commands: CommandRunner;
	readonly clock: Clock;
	/** Time of the server (the API's `Date` header or its own clock endpoint); a failure makes the clock check `unknown`. */
	readonly serverTime: () => Promise<Date>;
	readonly freeDiskBytes: (path: string) => Promise<number>;
}

/** The record next to the adapter's files that `collectResult` and a repeated `start` read; written before the job is started (the intent). */
interface RunRecord {
	readonly role: RunRole;
	readonly agentId: string;
	readonly model: string;
	readonly line: string;
	readonly effort: string;
	readonly sandbox: SandboxMode;
	readonly maxSeconds: number;
	readonly profileRights: readonly Right[];
	readonly droppedRights: readonly { readonly right: Right; readonly reason: string }[];
}

const DECLARED = {
	roles: ["planner", "implementer", "reviewer"],
	tools: ["sandbox:read-only", "sandbox:workspace-write"],
	kinds: [...RUN_ROLES],
} as const;
const CORE_CHECKS = [CHECK_EXECUTABLE, CHECK_SUPERVISOR, CHECK_JOBS, CHECK_IDENTITY, CHECK_ACCOUNT, "common.git", "common.disk", "common.clock"];
/** A start needs every one of these to pass (not merely not to fail). */
const START_CHECKS = [CHECK_EXECUTABLE, CHECK_SUPERVISOR, CHECK_JOBS, CHECK_IDENTITY, CHECK_ACCOUNT, CHECK_MODEL, CHECK_PRIVATE];

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function nearestExisting(target: string): Promise<string> {
	let current = path.resolve(target);
	for (;;) {
		if (await fs.stat(current).then(() => true, () => false)) return current;
		const parent = path.dirname(current);
		if (parent === current) return current;
		current = parent;
	}
}

const epochToIso = (seconds: number | null): string | null => (seconds === null ? null : new Date(seconds * 1000).toISOString());

export function createCodexAdapter(deps: CodexAdapterDeps): AgentAdapter {
	const { settings, clock, client } = deps;
	const tails = new Map<string, Promise<unknown>>();
	let gate: Promise<unknown> = Promise.resolve();

	/** One call at a time per execution: two `start` calls with the same id (a retry racing the first) must never launch twice. */
	const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
		const previous = tails.get(key) ?? Promise.resolve();
		const next = previous.then(work, work);
		const settled = next.then(() => undefined, () => undefined);
		tails.set(key, settled);
		void settled.then(() => {
			if (tails.get(key) === settled) tails.delete(key);
		});
		return next;
	};

	/** One start at a time on this worker, whatever the execution: the check for another live job and the start of this one are one step. */
	const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
		const next = gate.then(work, work);
		gate = next.then(() => undefined, () => undefined);
		return next;
	};

	const folderOf = (executionId: string): CodexExecutionStore => {
		if (!EXECUTION_ID.test(executionId)) throw new AdapterError("BadInput", "the execution id is not a valid folder name");
		return deps.openFolder(executionId);
	};

	/** The supervisor's answers are facts about the machine or a named error: an answer that cannot be read is `Unclear`, never a guess (D16). */
	const reading = async <T>(work: () => Promise<T>): Promise<T> => {
		try {
			return await work();
		} catch (error) {
			if (error instanceof CodexRunError) throw new AdapterError("Unclear", `codex-run.py: ${error.message}`);
			throw error;
		}
	};

	// ---------------------------------------------------------------- environment

	const attempt = async (name: string, run: () => Promise<EnvironmentCheck>): Promise<EnvironmentCheck> => {
		try {
			return await run();
		} catch (error) {
			return { name, status: "unknown", detail: errorText(error) };
		}
	};

	const checkExecutable = async (): Promise<EnvironmentCheck> => {
		// The program is not started by a check: its path is the machine setting, and it is the path every job is told to run.
		const info = await fs.stat(settings.codexPath).catch(() => null);
		return info !== null && info.isFile() ? { name: CHECK_EXECUTABLE, status: "pass" } : { name: CHECK_EXECUTABLE, status: "fail", detail: "the codex program is not at the path of the machine settings" };
	};

	const sameFolder = (a: string, b: string): boolean => isInside(a, b) && isInside(b, a);

	const supervisorChecks = async (model: string | undefined): Promise<EnvironmentCheck[]> => {
		let facts: CheckFacts;
		try {
			facts = await client.check();
		} catch (error) {
			const detail = errorText(error);
			const failed = error instanceof CodexRunError && (error.code === "unreachable" || error.code === "version" || error.code === "bad_reply");
			const status = failed ? "fail" : "unknown";
			return [
				{ name: CHECK_SUPERVISOR, status, detail },
				{ name: CHECK_JOBS, status: "unknown", detail: "the supervisor did not answer" },
				{ name: CHECK_IDENTITY, status: "unknown", detail: "the supervisor did not answer" },
				{ name: CHECK_ACCOUNT, status: "unknown", detail: "the supervisor did not answer" },
				model === undefined ? { name: CHECK_MODEL, status: "unknown", detail: "no model requested" } : { name: CHECK_MODEL, status: "unknown", detail: "the supervisor did not answer" },
			];
		}
		const checks: EnvironmentCheck[] = [{ name: CHECK_SUPERVISOR, status: "pass", detail: "codex-run.py answers on its JSON interface" }];
		if (!sameFolder(facts.jobs_dir, settings.jobsDir)) checks.push({ name: CHECK_JOBS, status: "fail", detail: "the supervisor keeps its jobs in another folder than the machine settings name" });
		else checks.push(facts.jobs_dir_writable ? { name: CHECK_JOBS, status: "pass" } : { name: CHECK_JOBS, status: "fail", detail: "the jobs folder is not writable" });
		checks.push(facts.identity_readable ? { name: CHECK_IDENTITY, status: "pass" } : { name: CHECK_IDENTITY, status: "fail", detail: "the creation time of a process cannot be read, so a process cannot be told from a reused pid" });
		checks.push(facts.account.allowed ? { name: CHECK_ACCOUNT, status: "pass" } : { name: CHECK_ACCOUNT, status: "fail", detail: facts.account.reason.slice(0, 200) });
		checks.push(checkModel(model, facts));
		return checks;
	};

	const checkModel = (model: string | undefined, facts: CheckFacts): EnvironmentCheck => {
		if (model === undefined) return { name: CHECK_MODEL, status: "unknown", detail: "no model requested" };
		const choice = parseModel(model, settings.defaultEffort);
		if ("refused" in choice) return { name: CHECK_MODEL, status: "fail", detail: choice.refused };
		if (!(settings.allowedModels as readonly string[]).includes(choice.line)) return { name: CHECK_MODEL, status: "fail", detail: `${choice.line} is not allowed by the profile` };
		const known = facts.models[choice.line];
		if (known === undefined || known === null) return { name: CHECK_MODEL, status: "fail", detail: `no ${choice.line} model is available to the supervisor${facts.models_error ? `: ${facts.models_error.slice(0, 150)}` : ""}` };
		return known.efforts.includes(choice.effort) ? { name: CHECK_MODEL, status: "pass", detail: known.slug } : { name: CHECK_MODEL, status: "fail", detail: `${known.slug} does not support effort ${choice.effort}` };
	};

	const checkPrivate = async (worktreePath: string | undefined, repositoryUrl: string | undefined): Promise<EnvironmentCheck> => {
		if (worktreePath === undefined) return { name: CHECK_PRIVATE, status: "unknown", detail: "no repository path given" };
		const answer = await deps.visibility.check(worktreePath, repositoryUrl);
		return { name: CHECK_PRIVATE, status: answer.visibility === "private" ? "pass" : answer.visibility === "public" ? "fail" : "unknown", detail: answer.detail.slice(0, 200) };
	};

	const validateEnvironment: AgentAdapter["validateEnvironment"] = async (request = {}) => {
		const checks: EnvironmentCheck[] = [await attempt(CHECK_EXECUTABLE, checkExecutable)];
		checks.push(...(await supervisorChecks(request.model)));
		checks.push(await attempt(CHECK_PRIVATE, () => checkPrivate(request.repositoryPath, request.repositoryUrl)));
		checks.push(
			...(await commonChecks({
				commands: deps.commands,
				gitPath: settings.gitPath,
				minGitVersion: settings.minGitVersion,
				diskPath: await nearestExisting(settings.executionsRoot),
				minFreeGb: settings.minFreeGb,
				freeDiskBytes: deps.freeDiskBytes,
				now: () => clock.now(),
				serverTime: deps.serverTime,
				maxClockSkewSeconds: settings.maxClockSkewSeconds,
				repositoryPath: request.repositoryPath,
			})),
		);
		return checks;
	};

	const getCapabilities: AgentAdapter["getCapabilities"] = async (): Promise<AdapterCapabilities> => {
		const checks = await validateEnvironment();
		const core = CORE_CHECKS.every((name) => checks.find((check) => check.name === name)?.status === "pass");
		const nothingFailed = checks.every((check) => check.status !== "fail");
		const declared = [...DECLARED.roles, ...DECLARED.kinds, "cancel"];
		const verified = core && nothingFailed ? declared : [];
		return {
			roles: [...DECLARED.roles],
			tools: [...DECLARED.tools],
			kinds: [...DECLARED.kinds],
			// A question can be answered with `codex-run.py reply`, but no operation of this adapter does it yet.
			resume: false,
			cancel: true,
			usage: USAGE_SOURCE,
			verified,
			unverified: declared.filter((name) => !verified.includes(name)),
		};
	};

	// ---------------------------------------------------------------- run lookup

	const readRecord = async (store: CodexExecutionStore): Promise<RunRecord | null> => {
		try {
			const parsed: unknown = JSON.parse(await fs.readFile(codexFiles(store.dir).run, "utf8"));
			if (typeof parsed !== "object" || parsed === null) return null;
			const record = parsed as Partial<RunRecord>;
			if (!RUN_ROLES.includes(record.role as RunRole) || typeof record.model !== "string") return null;
			return {
				role: record.role as RunRole,
				agentId: String(record.agentId ?? ""),
				model: record.model,
				line: String(record.line ?? ""),
				effort: String(record.effort ?? ""),
				sandbox: record.sandbox === "workspace-write" ? "workspace-write" : "read-only",
				maxSeconds: Number(record.maxSeconds ?? 0),
				profileRights: record.profileRights ?? [],
				droppedRights: record.droppedRights ?? [],
			};
		} catch {
			return null;
		}
	};

	/** The job of an execution: by the stored job id, else by the tag the job was started with (a crash between the start and the record of the id). Null when there is none. */
	const jobOf = async (store: CodexExecutionStore, executionId: string): Promise<{ view: JobView | null; recorded: boolean }> => {
		const stored = await store.readLaunchId();
		if (stored !== null) return { view: await reading(() => client.status(stored)), recorded: true };
		const found = await reading(() => client.list({ tag: executionId }));
		const own = found.jobs.filter((job) => job.tag === executionId);
		if (own.length > 1) throw new AdapterError("Unclear", `${own.length} jobs carry the tag of ${executionId}: ${own.map((job) => job.job).join(", ")}`);
		const view = own[0];
		if (view === undefined) {
			if (found.unreadable.length > 0) throw new AdapterError("Unclear", `a job folder cannot be read (${found.unreadable.slice(0, 3).join(", ")}): it may be this execution's`);
			return { view: null, recorded: false };
		}
		await store.writeLaunchId(view.job);
		return { view, recorded: true };
	};

	/** The job folder is trusted only inside the jobs folder of the machine settings: a reply naming another place is an error, not a path to read. */
	const jobFolderOf = (view: JobView): string => {
		if (!isInside(settings.jobsDir, view.job_dir)) throw new AdapterError("Unclear", "the supervisor named a job folder outside the jobs folder");
		return view.job_dir;
	};

	// ---------------------------------------------------------------- start

	const startLocked = async (input: ReturnType<typeof StartInputSchema.parse>): Promise<StartResult> => {
		const store = folderOf(input.executionId);
		const existing = await jobOf(store, input.executionId);
		if (existing.view !== null) {
			const record = await readRecord(store);
			return { launchId: existing.view.job, profileRights: record?.profileRights ?? [], droppedRights: record?.droppedRights ?? [] };
		}

		const choice = parseModel(input.model, settings.defaultEffort);
		if ("refused" in choice) throw new AdapterError("BadInput", choice.refused);
		const worktree = path.resolve(input.worktreePath);
		// A worktree inside a folder the agent must not touch would make the sandbox's own folders protected ones.
		if ([settings.executionsRoot, settings.jobsDir, ...settings.protectedPaths].some((protectedPath) => isInside(protectedPath, worktree))) {
			throw new AdapterError("PermissionDenied", "the worktree is inside a protected folder");
		}

		const checks = await validateEnvironment({ model: input.model, repositoryPath: worktree, ...(input.repositoryUrl === undefined ? {} : { repositoryUrl: input.repositoryUrl }) });
		const named = (name: string): EnvironmentCheck | undefined => checks.find((check) => check.name === name);
		const privacy = named(CHECK_PRIVATE);
		if (privacy?.status === "fail") throw new AdapterError("PermissionDenied", `Codex runs are for private repositories only: ${privacy.detail ?? "the repository is public"}`);
		if (named(CHECK_ACCOUNT)?.status === "fail") throw new AdapterError("PermissionDenied", `the Codex account is not allowed: ${named(CHECK_ACCOUNT)?.detail ?? ""}`);
		const bad = checks.filter((check) => check.status === "fail" || (check.status !== "pass" && START_CHECKS.includes(check.name)));
		if (bad.length > 0) throw new AdapterError("EnvironmentFailed", `environment checks not passed: ${bad.map((check) => `${check.name} (${check.status}${check.detail ? `: ${check.detail}` : ""})`).join("; ")}`);

		const { profile, dropped } = buildCodexProfile({ role: input.role, rights: input.rights });
		const files = codexFiles(store.dir);
		const record: RunRecord = { role: input.role, agentId: input.agentId, model: input.model, line: choice.line, effort: choice.effort, sandbox: profile.sandbox, maxSeconds: input.maxSeconds, profileRights: profile.rights, droppedRights: dropped };

		return oneAtATime(async () => {
			const active = await reading(() => client.list({ active: true }));
			if (active.jobs.length > 0 || active.unreadable.length > 0) {
				const names = [...active.jobs.map((job) => job.job), ...active.unreadable];
				throw busyRefusal(names);
			}
			// The files are written through the folder's ledger: run.json, written last, records the identity of the folder and of
			// every file, and `cleanup` removes exactly those by identity (deploy/owned-write.ts).
			const folder = await OwnedFolder.create(files.folder, path.basename(files.run));
			await folder.write(path.basename(files.prompt), taskDocument(input.role, input.prompt, profile));
			// The intent is written before the job is started: a crash after it is found again by the tag, never by a second start.
			await folder.writeLedger(record);
			let view: JobView;
			try {
				view = await client.start({ line: choice.line, effort: choice.effort, promptFile: files.prompt, cwd: worktree, readOnly: profile.sandbox === "read-only", runSeconds: Math.ceil(input.maxSeconds), tag: input.executionId });
			} catch (error) {
				if (error instanceof CodexRunError && error.code === "refused") throw new AdapterError("PermissionDenied", `codex-run.py refused the job: ${error.message}`);
				if (error instanceof CodexRunError) throw new AdapterError("EnvironmentFailed", `codex-run.py could not start the job: ${error.message}`);
				throw error;
			}
			await store.writeLaunchId(view.job);
			return { launchId: view.job, profileRights: record.profileRights, droppedRights: record.droppedRights };
		});
	};

	const start: AgentAdapter["start"] = async (raw: StartInput) => {
		const parsed = StartInputSchema.safeParse(raw);
		if (!parsed.success) throw new AdapterError("BadInput", `invalid start input: ${parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		const input = parsed.data;
		if (!EXECUTION_ID.test(input.executionId)) throw new AdapterError("BadInput", "the execution id is not a valid folder name");
		if (!path.isAbsolute(input.worktreePath)) throw new AdapterError("BadInput", "the worktree path must be absolute");
		const choice = parseModel(input.model, settings.defaultEffort);
		if ("refused" in choice) throw new AdapterError("BadInput", choice.refused);
		return serial(input.executionId, () => startLocked(input));
	};

	// ---------------------------------------------------------------- reads

	const attach: AgentAdapter["attach"] = async (executionId): Promise<AttachOutcome> => {
		const store = folderOf(executionId);
		if ((await readRecord(store)) === null) return "start";
		let found: { view: JobView | null; recorded: boolean };
		try {
			found = await jobOf(store, executionId);
		} catch {
			return "unclear";
		}
		if (found.view === null) return found.recorded ? "unclear" : "start";
		if (found.view.lost && found.view.status === "blocked") return "died";
		return found.view.terminal ? "collect" : "attach";
	};

	const eventsFile = (view: JobView): string => path.join(jobFolderOf(view), "events.jsonl");

	const sizeOf = async (file: string): Promise<{ size: number; modified: Date | null }> => {
		const info = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw new AdapterError("Unclear", `the output cannot be read: ${error.message}`);
		});
		return info === null ? { size: 0, modified: null } : { size: info.size, modified: info.mtime };
	};

	const readEvents = async (view: JobView | null): Promise<{ summary: EventSummary; size: number }> => {
		const empty = summarizeEvents("", true);
		if (view === null) return { summary: empty, size: 0 };
		const file = eventsFile(view);
		const { size } = await sizeOf(file);
		if (size === 0 || size > MAX_EVENTS_BYTES) return { summary: empty, size };
		const text = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
			throw new AdapterError("Unclear", `the output cannot be read: ${error.message}`);
		});
		return { summary: summarizeEvents(text, view.terminal), size };
	};

	const usageOf = (summary: EventSummary, record: RunRecord | null, view: JobView | null): UsageReport => {
		const startedAt = epochToIso(view?.started ?? null);
		const endedAt = epochToIso(view?.ended ?? null);
		const end = view?.ended != null ? view.ended * 1000 : clock.now().getTime();
		const wall = view?.started == null ? null : Math.max(0, (end - view.started * 1000) / 1000);
		const base = { provider: "openai", model: view?.slug ?? record?.model ?? null, source: USAGE_SOURCE, startedAt, endedAt, wallSeconds: wall };
		if (summary.usage === null) return base;
		const withTokens = { ...base, tokensIn: summary.usage.inputTokens, tokensOut: summary.usage.outputTokens };
		const prices = settings.prices;
		if (prices === null) return withTokens;
		const cost = (summary.usage.inputTokens * prices.inputPerMillionTokens + summary.usage.outputTokens * prices.outputPerMillionTokens) / 1_000_000;
		return { ...withTokens, costEstimate: cost, priceTableVersion: prices.version };
	};

	const getStatus: AgentAdapter["getStatus"] = async (executionId): Promise<RunStatus> => {
		const store = folderOf(executionId);
		const record = await readRecord(store);
		const { view } = await jobOf(store, executionId);
		if (view === null && record === null) throw new AdapterError("BadInput", `no run ${executionId}: start it first`);
		const state: RunState = view === null ? "starting" : view.lost && view.status === "blocked" ? "lost" : view.terminal ? "exited" : view.recorded_status === "starting" ? "starting" : "running";
		const { summary, size } = await readEvents(view);
		const modified = view === null ? null : (await sizeOf(eventsFile(view))).modified;
		return { state, outputBytes: size, usage: usageOf(summary, record, view), lastOutputAt: modified?.toISOString() ?? null };
	};

	const streamOutput: AgentAdapter["streamOutput"] = async (executionId, fromOffset): Promise<StreamedOutput> => {
		const store = folderOf(executionId);
		if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) throw new AdapterError("BadInput", `offset ${fromOffset} is not a byte offset`);
		const { view } = await jobOf(store, executionId);
		if (view === null) {
			if (fromOffset > 0) throw new AdapterError("BadInput", `offset ${fromOffset} is outside the output of ${executionId} (0 bytes)`);
			return { chunks: [], nextOffset: 0 };
		}
		const file = eventsFile(view);
		const { size } = await sizeOf(file);
		if (fromOffset > size) throw new AdapterError("BadInput", `offset ${fromOffset} is outside the output of ${executionId} (${size} bytes)`);
		if (fromOffset === size) return { chunks: [], nextOffset: fromOffset };
		const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
			throw new AdapterError("Unclear", `the output cannot be read: ${error.message}`);
		});
		let bytes: Buffer;
		try {
			const buffer = Buffer.alloc(Math.min(STREAM_CHUNK_BYTES, size - fromOffset));
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, fromOffset);
			bytes = buffer.subarray(0, bytesRead);
		} finally {
			await handle.close();
		}
		let length = completeUtf8Length(bytes);
		// A half character at the very end of a job that is over will never be completed: send it as it is.
		if (length < bytes.length && fromOffset + bytes.length >= size && view.terminal) length = bytes.length;
		if (length === 0) return { chunks: [], nextOffset: fromOffset };
		return { chunks: [{ offset: fromOffset, text: bytes.subarray(0, length).toString("utf8") }], nextOffset: fromOffset + length };
	};

	// ---------------------------------------------------------------- cancel

	const cancel: AgentAdapter["cancel"] = async (executionId): Promise<CancelResult> => {
		const store = folderOf(executionId);
		let view: JobView | null;
		try {
			view = (await jobOf(store, executionId)).view;
		} catch {
			return { endConfirmed: false };
		}
		// No job: nothing runs, and a repeat of the start finds nothing to stop.
		if (view === null) return { endConfirmed: true };
		if (view.terminal && !view.supervisor.alive && !view.codex.alive) return { endConfirmed: true };
		try {
			return { endConfirmed: (await client.cancel(view.job)).endConfirmed };
		} catch (error) {
			if (error instanceof CodexRunError && error.code === "no_job") return { endConfirmed: true };
			return { endConfirmed: false };
		}
	};

	// ---------------------------------------------------------------- collect and cleanup

	const readReport = async (view: JobView): Promise<string | null> => {
		if (view.last_path === null) return null;
		const file = path.join(jobFolderOf(view), "last.md");
		const info = await fs.stat(file).catch(() => null);
		if (info === null) return null;
		if (info.size > MAX_REPORT_BYTES) return null;
		return fs.readFile(file, "utf8").catch(() => null);
	};

	const collectResult: AgentAdapter["collectResult"] = async (executionId): Promise<CollectedRun> => {
		const store = folderOf(executionId);
		const record = await readRecord(store);
		if (record === null) throw new AdapterError("Unclear", "the run record of the adapter is missing or unreadable");
		const { view, recorded } = await jobOf(store, executionId);
		if (view === null) {
			if (recorded) throw new AdapterError("Unclear", "the job folder of this run is gone");
			throw new AdapterError("BadInput", "the run never started: there is nothing to collect");
		}
		if (!view.terminal) throw new AdapterError("BadInput", "the run is still alive: wait for its end before collecting");
		const { summary } = await readEvents(view);
		const report = await readReport(view);
		const outcome = mapJobOutcome({ role: record.role, view, report, now: clock.now() });
		return { outcome, usage: usageOf(summary, record, view) };
	};

	const cleanup: AgentAdapter["cleanup"] = async (executionId): Promise<void> => {
		const store = folderOf(executionId);
		const { view } = await jobOf(store, executionId);
		if (view !== null) {
			if (!view.terminal) throw new AdapterError("BadInput", "the run is still alive: cancel it before cleanup");
			try {
				await client.cleanup(view.job);
			} catch (error) {
				if (error instanceof CodexRunError) throw new AdapterError("EnvironmentFailed", `codex-run.py could not remove the job folder: ${error.message}`);
				throw error;
			}
		}
		// Only the adapter's own folder inside the execution folder; the worktree and the runner's files are not ours.
		const files = codexFiles(store.dir);
		const problems = await OwnedFolder.remove(files.folder, path.basename(files.run));
		if (problems.length > 0) throw new AdapterError("EnvironmentFailed", `the adapter folder could not be removed: ${problems.join("; ").slice(0, 400)}`);
	};

	return { getCapabilities, validateEnvironment, start, attach, getStatus, streamOutput, cancel, collectResult, cleanup };
}
