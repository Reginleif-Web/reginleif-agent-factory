// The Claude adapter (agent-adapters.md; modules.md Phase 4, `F/adapters/claude/`): `claude -p` with stream JSON inside
// `raf exec`, one fixed session id per execution, the permission hook on every tool call. The adapter builds the command and
// the profile; the runner (another branch) runs the command and writes the execution folder; this file reads the folder back.
//
// What the adapter cannot do (fixed limits of the provider, agent-adapters.md): pause a running turn; survive the 50-run
// limit of `raf exec` (the runner copied the result into the execution folder, so nothing here relies on the run record
// after the end); and report exact usage: the result event's fields are not verified yet (audit task S3), so every usage
// figure is labelled `estimated`.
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
import { OwnedFolder } from "../../deploy/owned-write.ts";
import { commonChecks } from "../common-checks.ts";
import type { ExecutionStore, ProcessKiller, RunnerLauncher } from "../runner-boundary.ts";
import { buildLaunchSpec, claudeFiles, HOOK_SUBDIR, settingsDocument, taskDocument } from "./launch.ts";
import { isValidHost } from "./network.ts";
import { mapOutcome } from "./outcome.ts";
import { buildProfile } from "./profile.ts";
import type { ClaudeSettings } from "./settings.ts";
import { isInside } from "./permission.ts";
import { parseStream, type StreamSummary } from "./stream.ts";

export const CHECK_EXECUTABLE = "claude.executable";
export const CHECK_RIG_EXEC = "claude.rig-exec";
export const CHECK_ACCOUNT = "claude.account";
export const CHECK_MODEL = "claude.model";

/** Usage is `estimated` until the output format is verified in a live run (audit task S3); then this becomes "reported". */
export const USAGE_SOURCE = "estimated" as const;

/** `raf exec stop` gives the runner this long before the job is killed (agent-adapters.md, "What an adapter cannot do"). */
export const CANCEL_GRACE_MS = 5000;
/** Looks for the end this often while waiting; one poll of the runner is about this long (rig-exec-design.md, EXEC_WAIT_POLL_MS). */
export const CANCEL_POLL_MS = 250;
/** After the kill, the end is looked for this long before it is reported as not confirmed. */
export const CANCEL_AFTER_KILL_MS = 2000;

const STREAM_CHUNK_BYTES = 1 << 20;
/** The result event is the last line, so the whole output is read; a run that wrote more than this is reported, not guessed at. */
const MAX_OUTPUT_BYTES = 64 << 20;
const STDERR_TAIL_BYTES = 2000;

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/u;

export interface ClaudeAdapterDeps {
	readonly settings: ClaudeSettings;
	readonly openFolder: (executionId: string) => ExecutionStore;
	readonly launcher: RunnerLauncher;
	readonly killer: ProcessKiller;
	readonly commands: CommandRunner;
	readonly clock: Clock;
	/** Time of the server (the API's `Date` header or its own clock endpoint); a failure makes the clock check `unknown`. */
	readonly serverTime: () => Promise<Date>;
	readonly freeDiskBytes: (path: string) => Promise<number>;
}

/** The record next to the runner's files that `collectResult` and a repeated `start` read. */
interface RunRecord {
	readonly role: RunRole;
	readonly agentId: string;
	readonly model: string;
	readonly sessionId: string;
	readonly profileRights: readonly Right[];
	readonly droppedRights: readonly { readonly right: Right; readonly reason: string }[];
}

const DECLARED = {
	roles: ["planner", "implementer", "reviewer"],
	tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "WebFetch"],
	kinds: [...RUN_ROLES],
} as const;
const CORE_CHECKS = [CHECK_EXECUTABLE, CHECK_RIG_EXEC, CHECK_ACCOUNT, "common.git", "common.disk", "common.clock"];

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

/** Length of the longest prefix of `bytes` that does not end inside a UTF-8 character. */
export function completeUtf8Length(bytes: Buffer): number {
	const n = bytes.length;
	for (let back = 1; back <= Math.min(3, n); back++) {
		const byte = bytes[n - back] ?? 0;
		if ((byte & 0xc0) === 0x80) continue; // a continuation byte: keep looking for its lead
		const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return need > back ? n - back : n;
	}
	return n;
}

export function createClaudeAdapter(deps: ClaudeAdapterDeps): AgentAdapter {
	const { settings, clock } = deps;
	const tails = new Map<string, Promise<unknown>>();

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

	const folderOf = (executionId: string): ExecutionStore => {
		if (!EXECUTION_ID.test(executionId)) throw new AdapterError("BadInput", "the execution id is not a valid folder name");
		return deps.openFolder(executionId);
	};

	// ---------------------------------------------------------------- environment

	const checkExecutable = async (): Promise<EnvironmentCheck> => {
		const info = await fs.stat(settings.claudePath).catch(() => null);
		if (info === null || !info.isFile()) return { name: CHECK_EXECUTABLE, status: "fail", detail: "the claude program is not at the path of the machine settings" };
		const version = await deps.commands.run(settings.claudePath, ["--version"], { timeoutMs: 15_000 });
		return version.code === 0 ? { name: CHECK_EXECUTABLE, status: "pass", detail: version.stdout.trim().slice(0, 80) } : { name: CHECK_EXECUTABLE, status: "fail", detail: `claude --version exited with ${version.code}` };
	};

	/** `recordsAnswered`: the launcher's probe (a `raf exec list` that must give the runs list, or it throws) has just answered, so the program is not asked again. */
	const checkRigExec = async (recordsAnswered: boolean): Promise<EnvironmentCheck> => {
		const info = await fs.stat(settings.rigPath).catch(() => null);
		if (info === null || !info.isFile()) return { name: CHECK_RIG_EXEC, status: "fail", detail: "raf is not at the path of the machine settings" };
		if (recordsAnswered) return { name: CHECK_RIG_EXEC, status: "pass", detail: "the launcher read the raf records just now" };
		const listed = await deps.commands.run(settings.rigPath, ["exec", "list"], { timeoutMs: 20_000 });
		if (listed.code !== 0) return { name: CHECK_RIG_EXEC, status: "fail", detail: `raf exec list exited with ${listed.code}` };
		try {
			const parsed: unknown = JSON.parse(listed.stdout);
			const runs = typeof parsed === "object" && parsed !== null ? (parsed as { runs?: unknown }).runs : undefined;
			return Array.isArray(runs) ? { name: CHECK_RIG_EXEC, status: "pass", detail: `${runs.length} runs recorded` } : { name: CHECK_RIG_EXEC, status: "fail", detail: "raf exec list gave no runs list" };
		} catch {
			return { name: CHECK_RIG_EXEC, status: "fail", detail: "raf exec list did not answer with JSON" };
		}
	};

	/** The signed-in account comes from `claude auth status`; the adapter never opens the login files. The field names are not verified (S3). */
	const checkAccount = async (): Promise<EnvironmentCheck> => {
		if (settings.allowedAccounts.length === 0) return { name: CHECK_ACCOUNT, status: "fail", detail: "no account is on the allowlist" };
		const status = await deps.commands.run(settings.claudePath, ["auth", "status"], { timeoutMs: 20_000 });
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(status.stdout);
		} catch {
			parsed = null;
		}
		const object = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
		if (object !== null && object.loggedIn === false) return { name: CHECK_ACCOUNT, status: "fail", detail: "no account is signed in" };
		const nested = typeof object?.account === "object" && object.account !== null ? (object.account as Record<string, unknown>) : {};
		const account = [object?.email, object?.account, nested.email, nested.name, object?.user].find((value): value is string => typeof value === "string" && value !== "");
		if (account === undefined) return { name: CHECK_ACCOUNT, status: "unknown", detail: "the signed-in account could not be read" };
		const allowed = settings.allowedAccounts.some((item) => item.toLowerCase() === account.toLowerCase());
		return allowed ? { name: CHECK_ACCOUNT, status: "pass" } : { name: CHECK_ACCOUNT, status: "fail", detail: "the signed-in account is not on the allowlist" };
	};

	const checkModel = (model: string | undefined): EnvironmentCheck => {
		if (model === undefined) return { name: CHECK_MODEL, status: "unknown", detail: "no model requested" };
		return settings.allowedModels.includes(model) ? { name: CHECK_MODEL, status: "pass" } : { name: CHECK_MODEL, status: "fail", detail: `${model} is not allowed by the profile` };
	};

	const attempt = async (name: string, run: () => Promise<EnvironmentCheck>): Promise<EnvironmentCheck> => {
		try {
			return await run();
		} catch (error) {
			return { name, status: "unknown", detail: errorText(error) };
		}
	};

	/**
	 * The questions are independent, so they are asked together: each is a program start (tens to hundreds of milliseconds on the
	 * owner's machine), and a start of a run waits for all of them. The answers keep their fixed order.
	 */
	const checkEnvironment = async (request: Parameters<AgentAdapter["validateEnvironment"]>[0] = {}, recordsAnswered = false): Promise<EnvironmentCheck[]> => {
		const [executable, rigExec, account, common] = await Promise.all([
			attempt(CHECK_EXECUTABLE, checkExecutable),
			attempt(CHECK_RIG_EXEC, () => checkRigExec(recordsAnswered)),
			attempt(CHECK_ACCOUNT, checkAccount),
			(async () => commonChecks({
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
			}))(),
		]);
		return [executable, rigExec, account, checkModel(request.model), ...common];
	};

	const validateEnvironment: AgentAdapter["validateEnvironment"] = (request = {}) => checkEnvironment(request);

	const getCapabilities: AgentAdapter["getCapabilities"] = async (): Promise<AdapterCapabilities> => {
		const checks = await validateEnvironment();
		const core = CORE_CHECKS.every((name) => checks.find((check) => check.name === name)?.status === "pass");
		const nothingFailed = checks.every((check) => check.status !== "fail");
		const verified = core && nothingFailed ? [...DECLARED.roles, ...DECLARED.kinds, "cancel"] : [];
		const declared = [...DECLARED.roles, ...DECLARED.kinds, "cancel"];
		return {
			roles: [...DECLARED.roles],
			tools: [...DECLARED.tools],
			kinds: [...DECLARED.kinds],
			// Resume by session id is not used by any operation of this adapter yet.
			resume: false,
			cancel: true,
			usage: USAGE_SOURCE,
			verified,
			unverified: declared.filter((name) => !verified.includes(name)),
		};
	};

	// ---------------------------------------------------------------- run lookup

	/** What the folder and the launcher say about an execution; `unclear` is never turned into a guess (D16, F10). */
	const lookup = async (store: ExecutionStore, executionId: string): Promise<{ kind: "none" } | { kind: "live"; launchId: string }> => {
		const state = await store.classify();
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		if (state.state === "not-started") {
			let probe;
			try {
				probe = await deps.launcher.probe(executionId);
			} catch (error) {
				throw new AdapterError("Unclear", `the raf exec records cannot be read: ${errorText(error)}`);
			}
			if (probe === null || !probe.alive) return { kind: "none" };
			await store.writeLaunchId(probe.launchId);
			return { kind: "live", launchId: probe.launchId };
		}
		const stored = await store.readLaunchId();
		if (stored !== null) return { kind: "live", launchId: stored };
		let probe;
		try {
			probe = await deps.launcher.probe(executionId);
		} catch (error) {
			throw new AdapterError("Unclear", `the raf exec records cannot be read: ${errorText(error)}`);
		}
		if (probe === null) throw new AdapterError("Unclear", "a run exists in the folder but no launch id is known");
		await store.writeLaunchId(probe.launchId);
		return { kind: "live", launchId: probe.launchId };
	};

	const readRecord = async (store: ExecutionStore): Promise<RunRecord | null> => {
		try {
			const parsed: unknown = JSON.parse(await fs.readFile(claudeFiles(store.dir).run, "utf8"));
			if (typeof parsed !== "object" || parsed === null) return null;
			const record = parsed as Partial<RunRecord>;
			if (!RUN_ROLES.includes(record.role as RunRole) || typeof record.model !== "string") return null;
			return { role: record.role as RunRole, agentId: String(record.agentId ?? ""), model: record.model, sessionId: String(record.sessionId ?? ""), profileRights: record.profileRights ?? [], droppedRights: record.droppedRights ?? [] };
		} catch {
			return null;
		}
	};

	// ---------------------------------------------------------------- start

	const startLocked = async (input: ReturnType<typeof StartInputSchema.parse>): Promise<StartResult> => {
		const store = folderOf(input.executionId);
		const existing = await lookup(store, input.executionId);
		if (existing.kind === "live") {
			const record = await readRecord(store);
			return { launchId: existing.launchId, profileRights: record?.profileRights ?? [], droppedRights: record?.droppedRights ?? [] };
		}

		// `lookup` found no run, and a lookup that finds none has just read the raf records through the launcher's probe: that is the
		// `raf exec list` check, so it is not run a second time (one program start fewer in every start).
		const checks = await checkEnvironment({ model: input.model }, true);
		const bad = checks.filter((check) => check.status === "fail" || (check.status !== "pass" && [CHECK_EXECUTABLE, CHECK_RIG_EXEC, CHECK_ACCOUNT, CHECK_MODEL].includes(check.name)));
		if (bad.length > 0) throw new AdapterError("EnvironmentFailed", `environment checks not passed: ${bad.map((check) => `${check.name} (${check.status}${check.detail ? `: ${check.detail}` : ""})`).join("; ")}`);

		const files = claudeFiles(store.dir);
		const protectedPaths = [settings.executionsRoot, ...settings.protectedPaths];
		const worktree = path.resolve(input.worktreePath);
		// A worktree inside a folder the agent must not touch would make the profile's own directories protected ones.
		if (protectedPaths.some((protectedPath) => isInside(protectedPath, worktree))) {
			throw new AdapterError("PermissionDenied", "the worktree is inside a protected folder");
		}
		// The text a shell command may not name: the protected folders by their absolute path, and the name of the hook folder, which a relative path
		// (`../../<execution>/claude-hook/registry.json`) reaches without ever naming the executions root.
		const built = buildProfile({ role: input.role, rights: input.rights, worktreePath: worktree, taskDir: files.folder, protectedText: [...protectedPaths, HOOK_SUBDIR], extraNetworkHosts: input.extraNetworkHosts });
		const spec = buildLaunchSpec(settings, { executionId: input.executionId, worktreePath: worktree, model: input.model, maxSeconds: input.maxSeconds, extraNetworkHosts: input.extraNetworkHosts }, built.profile, files);
		if (built.profile.allowedTools.some((rule) => rule.startsWith("-"))) throw new AdapterError("BadInput", "a tool rule would be read as an option");

		const record: RunRecord = { role: input.role, agentId: input.agentId, model: input.model, sessionId: spec.args[spec.args.indexOf("--session-id") + 1] ?? "", profileRights: built.profile.rights, droppedRights: built.dropped };
		// The files are written through the folder's ledger: run.json, written last, records the identity of the folder and of every
		// file, and `cleanup` removes exactly those by identity (deploy/owned-write.ts).
		// The run's registry credential goes only to the hook, in a folder the agent may not read (launch.ts HOOK_SUBDIR); it is written before
		// the settings that name it, and never into the run record, the spec or the agent's environment.
		let registryFile: string | null = null;
		if (input.registry !== undefined) {
			const hookFolder = await OwnedFolder.create(files.hookFolder, path.basename(files.hookLedger));
			await hookFolder.write(path.basename(files.registry), JSON.stringify(input.registry));
			await hookFolder.writeLedger({});
			registryFile = files.registry;
		}
		const folder = await OwnedFolder.create(files.folder, path.basename(files.run));
		await folder.write(path.basename(files.task), taskDocument(input.role, input.prompt, input.extraNetworkHosts));
		await folder.write(path.basename(files.profile), JSON.stringify(built.profile, null, 2));
		await folder.write(path.basename(files.settings), settingsDocument(settings, files.profile, registryFile));
		await folder.writeLedger(record);
		// The intent is written last and before the launch: a crash before it leaves nothing the runner could start from,
		// a crash after it is found by `lookup` through the launcher's records, never by a second start.
		await store.writeSpec(spec);
		const launchId = await deps.launcher.launch(input.executionId);
		await store.writeLaunchId(launchId);
		return { launchId, profileRights: record.profileRights, droppedRights: record.droppedRights };
	};

	const start: AgentAdapter["start"] = async (raw: StartInput) => {
		const parsed = StartInputSchema.safeParse(raw);
		if (!parsed.success) throw new AdapterError("BadInput", `invalid start input: ${parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		const input = parsed.data;
		if (!EXECUTION_ID.test(input.executionId)) throw new AdapterError("BadInput", "the execution id is not a valid folder name");
		if (!MODEL.test(input.model)) throw new AdapterError("BadInput", "the model name is not valid");
		if (!path.isAbsolute(input.worktreePath)) throw new AdapterError("BadInput", "the worktree path must be absolute");
		const hostBad = input.extraNetworkHosts.find((host) => !isValidHost(host.trim().toLowerCase()));
		if (hostBad !== undefined) throw new AdapterError("BadInput", "an extra network host is not a host name");
		return serial(input.executionId, () => startLocked(input));
	};

	// ---------------------------------------------------------------- reads

	const attach: AgentAdapter["attach"] = async (executionId): Promise<AttachOutcome> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		switch (state.state) {
			case "finished":
				return "collect";
			case "running":
				return "attach";
			case "died":
				return "died";
			case "unclear":
				return "unclear";
			case "not-started": {
				try {
					const probe = await deps.launcher.probe(executionId);
					// A runner that is still starting has no marker yet; one that ended without a marker never ran the agent.
					return probe !== null && probe.alive ? "attach" : "start";
				} catch {
					return "unclear";
				}
			}
		}
	};

	const readStdout = async (store: ExecutionStore): Promise<{ text: string; tooLarge: boolean }> => {
		const size = await store.outputSize("stdout");
		if (size > MAX_OUTPUT_BYTES) return { text: "", tooLarge: true };
		const parts: Buffer[] = [];
		let offset = 0;
		while (offset < size) {
			const read = await store.readOutput("stdout", offset, STREAM_CHUNK_BYTES);
			if (read.kind !== "ok") {
				if (read.kind === "absent") break;
				throw new AdapterError("Unclear", `the output cannot be read: ${read.error}`);
			}
			if (read.nextOffset <= offset) break;
			parts.push(read.bytes);
			offset = read.nextOffset;
		}
		return { text: Buffer.concat(parts).toString("utf8"), tooLarge: false };
	};

	const usageOf = async (store: ExecutionStore, summary: StreamSummary, model: string | null, endedAt: string | null): Promise<UsageReport> => {
		const marker = await store.readMarker();
		const startedAt = marker.kind === "ok" ? marker.value.startedAt : null;
		const tokens = summary.result?.usage ?? summary.usage;
		const end = endedAt === null ? clock.now() : new Date(endedAt);
		const start = startedAt === null ? null : new Date(startedAt);
		const wall = start === null || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) ? null : Math.max(0, (end.getTime() - start.getTime()) / 1000);
		const base = { provider: "anthropic", model: model ?? summary.model, source: USAGE_SOURCE, startedAt, endedAt, wallSeconds: wall };
		if (tokens === null) return base;
		const prices = settings.prices;
		const withTokens = { ...base, tokensIn: tokens.inputTokens, tokensOut: tokens.outputTokens };
		if (prices === null) return withTokens;
		const cost = (tokens.inputTokens * prices.inputPerMillionTokens + tokens.outputTokens * prices.outputPerMillionTokens) / 1_000_000;
		return { ...withTokens, costEstimate: cost, priceTableVersion: prices.version };
	};

	const getStatus: AgentAdapter["getStatus"] = async (executionId): Promise<RunStatus> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		if (state.state === "not-started" && (await store.readSpec()).kind !== "ok") throw new AdapterError("BadInput", `no run ${executionId}: start it first`);
		const mapped: RunState = state.state === "not-started" ? "starting" : state.state === "running" ? "running" : state.state === "finished" ? "exited" : "lost";
		const { text } = await readStdout(store);
		const summary = parseStream(text, false);
		const record = await readRecord(store);
		const endedAt = state.state === "finished" ? state.exit.endedAt : null;
		return {
			state: mapped,
			outputBytes: await store.outputSize("stdout"),
			usage: await usageOf(store, summary, record?.model ?? null, endedAt),
			lastOutputAt: (await store.outputModifiedAt("stdout"))?.toISOString() ?? null,
		};
	};

	const streamOutput: AgentAdapter["streamOutput"] = async (executionId, fromOffset): Promise<StreamedOutput> => {
		const store = folderOf(executionId);
		if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) throw new AdapterError("BadInput", `offset ${fromOffset} is not a byte offset`);
		const size = await store.outputSize("stdout");
		if (fromOffset > size) throw new AdapterError("BadInput", `offset ${fromOffset} is outside the output of ${executionId} (${size} bytes)`);
		if (fromOffset === size) return { chunks: [], nextOffset: fromOffset };
		const read = await store.readOutput("stdout", fromOffset, STREAM_CHUNK_BYTES);
		if (read.kind === "absent") return { chunks: [], nextOffset: fromOffset };
		if (read.kind === "unreadable") throw new AdapterError("Unclear", `the output cannot be read: ${read.error}`);
		let length = completeUtf8Length(read.bytes);
		// A half character at the very end of a run that is over will never be completed: send it as it is.
		if (length < read.bytes.length && read.nextOffset >= size && (await store.classify()).state === "finished") length = read.bytes.length;
		if (length === 0) return { chunks: [], nextOffset: fromOffset };
		return { chunks: [{ offset: fromOffset, text: read.bytes.subarray(0, length).toString("utf8") }], nextOffset: fromOffset + length };
	};

	// ---------------------------------------------------------------- cancel

	const hasEnded = async (store: ExecutionStore, executionId: string): Promise<boolean> => {
		const state = await store.classify();
		if (state.state === "finished" || state.state === "died") return true;
		if (state.state !== "not-started") return false;
		try {
			const probe = await deps.launcher.probe(executionId);
			return probe === null || !probe.alive;
		} catch {
			return false;
		}
	};

	const waitForEnd = async (store: ExecutionStore, executionId: string, totalMs: number): Promise<boolean> => {
		for (let waited = 0; ; waited += CANCEL_POLL_MS) {
			if (await hasEnded(store, executionId)) return true;
			if (waited >= totalMs) return false;
			await clock.sleep(CANCEL_POLL_MS);
		}
	};

	const cancel: AgentAdapter["cancel"] = async (executionId): Promise<CancelResult> => {
		const store = folderOf(executionId);
		const first = await store.classify();
		if (first.state === "finished") return { endConfirmed: true };
		if (first.state === "unclear") return { endConfirmed: false };
		// The request file is what a runner that has not started yet will see; the stop of `raf exec` is the request to one that has.
		await store.requestStop("cancel");
		const launchId = await store.readLaunchId();
		if (launchId !== null) await deps.launcher.stop(launchId).catch(() => undefined);
		if (await waitForEnd(store, executionId, CANCEL_GRACE_MS)) return { endConfirmed: true };
		// The runner did not end within the grace: kill the whole process tree by identity (pid plus creation time).
		const state = await store.classify();
		const leader = (await store.unitLeader()) ?? (state.state === "running" ? { pid: state.marker.pid, createdAt: state.marker.createdAt } : null);
		if (leader !== null) await deps.killer.killTree(leader).catch(() => undefined);
		return { endConfirmed: await waitForEnd(store, executionId, CANCEL_AFTER_KILL_MS) };
	};

	// ---------------------------------------------------------------- collect and cleanup

	const collectResult: AgentAdapter["collectResult"] = async (executionId): Promise<CollectedRun> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		const record = await readRecord(store);
		if (record === null) throw new AdapterError("Unclear", "the run record of the adapter is missing or unreadable");
		const empty = parseStream("", true);
		switch (state.state) {
			case "not-started":
				throw new AdapterError("BadInput", "the run never started: there is nothing to collect");
			case "running":
				throw new AdapterError("BadInput", "the run is still alive: wait for its end before collecting");
			case "unclear":
				return { outcome: { status: "unclear", reason: `the execution folder cannot be read: ${state.reason}`.slice(0, 400) }, usage: await usageOf(store, empty, record.model, null) };
			case "died": {
				const { text } = await readStdout(store);
				const summary = parseStream(text, true);
				return { outcome: { status: "died", reason: "the runner process is gone and left no exit file" }, usage: await usageOf(store, summary, record.model, null) };
			}
			case "finished": {
				const { text, tooLarge } = await readStdout(store);
				if (tooLarge) return { outcome: { status: "schemaFinding", findings: [`the output is larger than ${MAX_OUTPUT_BYTES} bytes and was not read`] }, usage: await usageOf(store, empty, record.model, state.exit.endedAt) };
				const summary = parseStream(text, true);
				const stderrSize = await store.outputSize("stderr");
				const tail = await store.readOutput("stderr", Math.max(0, stderrSize - STDERR_TAIL_BYTES), STDERR_TAIL_BYTES);
				const outcome = mapOutcome({ role: record.role, exit: state.exit, summary, stderrTail: tail.kind === "ok" ? tail.bytes.toString("utf8") : "", now: clock.now() });
				return { outcome, usage: await usageOf(store, summary, record.model, state.exit.endedAt) };
			}
		}
	};

	const cleanup: AgentAdapter["cleanup"] = async (executionId): Promise<void> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		if (state.state === "running") throw new AdapterError("BadInput", "the run is still alive: cancel it before cleanup");
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		// Only the adapter's own folder inside the execution folder; the worktree and the runner's files are not ours.
		const files = claudeFiles(store.dir);
		const problems = [...(await OwnedFolder.remove(files.hookFolder, path.basename(files.hookLedger))), ...(await OwnedFolder.remove(files.folder, path.basename(files.run)))];
		if (problems.length > 0) throw new AdapterError("EnvironmentFailed", `the adapter folder could not be removed: ${problems.join("; ").slice(0, 400)}`);
	};

	return { getCapabilities, validateEnvironment, start, attach, getStatus, streamOutput, cancel, collectResult, cleanup };
}
