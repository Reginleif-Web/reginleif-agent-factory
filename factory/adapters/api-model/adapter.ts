// The API-model adapter core (agent-adapters.md, "The API-model adapter core"; phase 5b M2): the nine operations of `AgentAdapter` for a
// model that is reached over HTTP. It serves the roles that need no tool (plan, review, generate) and nothing else: there is no channel
// through which a model could write into a worktree, so `implement` is refused here (layer 2 of the role ceiling; layer 1 is routing).
//
// One call is one run. The adapter works out what to send (the role's rules and answer shape, the task, for a review the diff made by our
// own read-only Git), refuses it when it holds a secret or does not fit the run's allowance, writes the request file, and has the runner
// start `api-call` (api-call-main.ts), which makes the one HTTP request. The adapter reads the files `api-call` left and maps them to the
// machine contract's outcomes (outcome.ts). The provider's facts (address, key name, prices, error codes) are the provider's (provider.ts).
//
// What the adapter cannot do (fixed limits): stop a request that is in flight at the provider (a cancel ends the wait, the request may still be
// served and billed: its cost is then counted at the worst case); read the cost of a call before the answer (the figure is the provider's, in the
// answer); resume anything (a call is one request, a retry is a new attempt with a new execution).
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { sectionBody } from "../../contracts/run-inputs.ts";
import { OwnedFolder } from "../../deploy/owned-write.ts";
import { findSecret } from "../../lib/secret-scan.ts";
import type { CredentialStore } from "../../worker/credentials.ts";
import {
	AdapterError,
	StartInputSchema,
	type AdapterCapabilities,
	type AgentAdapter,
	type AttachOutcome,
	type CancelResult,
	type Clock,
	type CollectedRun,
	type CommandRunner,
	type EnvironmentCheck,
	type RunRole,
	type RunState,
	type RunStatus,
	type StartInput,
	type StartResult,
	type StreamedOutput,
	type UsageReport,
} from "../api.ts";
import { completeUtf8Length } from "../claude/adapter.ts";
import { commonChecks } from "../common-checks.ts";
import type { ExecutionStore, LaunchSpec, ProcessKiller, RunnerLauncher } from "../runner-boundary.ts";
import { ApiFailureFileSchema, ApiResponseSchema, ApiRequestSchema, SentSchema, apiFiles, type ApiFiles, type ApiRequest } from "./files.ts";
import { mapApiRun, type MappedRun, type OutcomeFacts, type Spend } from "./outcome.ts";
import { preflight, type Allowance } from "./preflight.ts";
import { API_ROLES, isApiRole, systemText, userText, type ApiRole } from "./prompt.ts";
import type { ApiProvider, PriceRow } from "./provider.ts";
import type { ApiModelSettings } from "./settings.ts";

/** `raf exec stop` gives the runner this long before the job is killed. */
export const CANCEL_GRACE_MS = 5000;
export const CANCEL_POLL_MS = 250;
export const CANCEL_AFTER_KILL_MS = 2000;

const STREAM_CHUNK_BYTES = 1 << 20;
const STDERR_TAIL_BYTES = 1000;

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
/** A model name as the providers write it, a path-like `publisher/model:tag` of LM Studio included. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
/** A ref a diff is made against: no space, no leading dash, no control character. The Git layer checks it again (validateRev). */
const BASE_REF = /^[A-Za-z0-9_][^\s\x00-\x1f\x7f~^:?*[\\]{0,199}$/u;

export const checkName = (provider: ApiProvider, name: string): string => `${provider.id}.${name}`;

/** Makes the diff of a review: our own code with read-only Git in the review's detached worktree (the worker's wiring), never the model's. */
export interface ReviewDiffSource {
	diff(input: { readonly worktreePath: string; readonly baseRef: string; readonly repositoryUrl: string | undefined; readonly maxBytes: number }): Promise<{ readonly kind: "ok"; readonly diff: string } | { readonly kind: "too_large"; readonly bytes: number }>;
}

export interface ApiModelAdapterDeps {
	readonly provider: ApiProvider;
	readonly settings: ApiModelSettings;
	readonly openFolder: (executionId: string) => ExecutionStore;
	readonly launcher: RunnerLauncher;
	readonly killer: ProcessKiller;
	readonly commands: CommandRunner;
	readonly clock: Clock;
	readonly serverTime: () => Promise<Date>;
	readonly freeDiskBytes: (path: string) => Promise<number>;
	/** The credential store of the machine; read for the one check "is a key there" and for the model list, never kept. */
	readonly credentials: CredentialStore;
	readonly fetch: typeof fetch;
	readonly reviewDiff: ReviewDiffSource;
}

/** What `start` decided, for `collectResult` and a repeated `start`. Written with the request, before the run is launched. */
interface RunRecord {
	readonly role: RunRole;
	readonly agentId: string;
	readonly model: string;
	readonly inputTokens: number;
	readonly maxOutputTokens: number;
	readonly worstCaseCost: number;
	readonly allowance: Allowance | null;
	readonly priceTableVersion: string | null;
}

const DECLARED = {
	roles: ["planner", "reviewer", "generator"],
	// No tools: an API model reads only what the request holds and writes only its answer.
	tools: [] as string[],
	kinds: [...API_ROLES],
} as const;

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

type Found<T> = { readonly kind: "absent" } | { readonly kind: "ok"; readonly value: T };

export function createApiModelAdapter(deps: ApiModelAdapterDeps): AgentAdapter {
	const { provider, settings, clock } = deps;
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

	const rowOf = (model: string): PriceRow | null => provider.prices?.models[model] ?? null;

	// ---------------------------------------------------------------- environment

	const attempt = async (name: string, run: () => Promise<EnvironmentCheck>): Promise<EnvironmentCheck> => {
		try {
			return await run();
		} catch (error) {
			return { name, status: "unknown", detail: errorText(error).slice(0, 200) };
		}
	};

	/** Present or absent only: the value is dropped at once. */
	const keyPresent = async (): Promise<boolean> => {
		if (provider.credential === null) return true;
		const value = await deps.credentials.read(provider.credential);
		return value !== null && value.trim() !== "";
	};

	const checkKey = async (): Promise<EnvironmentCheck> => {
		const name = checkName(provider, "key");
		if (provider.credential === null) return { name, status: "pass", detail: "this endpoint takes no key" };
		return (await keyPresent()) ? { name, status: "pass", detail: "present" } : { name, status: "fail", detail: `the credential ${provider.credential} is not in the credential store` };
	};

	const checkProgram = async (): Promise<EnvironmentCheck> => {
		const name = checkName(provider, "api-call");
		const info = await fs.stat(settings.apiCallScriptPath).catch(() => null);
		return info?.isFile() === true ? { name, status: "pass" } : { name, status: "fail", detail: "the api-call program is not at the path of the machine settings" };
	};

	const checkModel = (model: string | undefined): EnvironmentCheck => {
		const name = checkName(provider, "model");
		if (model === undefined) return { name, status: "unknown", detail: "no model requested" };
		const row = rowOf(model);
		if (row === null) return { name, status: "fail", detail: `${model} has no row in the price table of the machine settings: an unknown price is never taken as zero` };
		return { name, status: "pass", detail: `price table ${provider.prices?.version ?? ""}`.trim() };
	};

	const checkRoles = (): EnvironmentCheck => ({ name: checkName(provider, "roles"), status: "pass", detail: `${API_ROLES.join(", ")} only; no tools` });

	/** The checks that need no network: what `start` requires. */
	const localChecks = async (model: string | undefined): Promise<EnvironmentCheck[]> => {
		const [key, program, disk] = await Promise.all([
			attempt(checkName(provider, "key"), checkKey),
			attempt(checkName(provider, "api-call"), checkProgram),
			(async () =>
				commonChecks({
					commands: deps.commands,
					gitPath: settings.gitPath,
					minGitVersion: settings.minGitVersion,
					diskPath: await nearestExisting(settings.executionsRoot),
					minFreeGb: settings.minFreeGb,
					freeDiskBytes: deps.freeDiskBytes,
					now: () => clock.now(),
					serverTime: deps.serverTime,
					maxClockSkewSeconds: settings.maxClockSkewSeconds,
					repositoryPath: undefined,
				}))(),
		]);
		return [key, program, checkModel(model), checkRoles(), ...disk];
	};

	const REQUIRED = (): string[] => [checkName(provider, "key"), checkName(provider, "api-call"), checkName(provider, "model")];

	const validateEnvironment: AgentAdapter["validateEnvironment"] = async (request = {}) => {
		const checks = await localChecks(request.model);
		if (provider.checks !== undefined && request.model !== undefined) {
			const present = checks.find((check) => check.name === checkName(provider, "key"))?.status === "pass";
			try {
				checks.push(
					...(await provider.checks({
						model: request.model,
						keyPresent: present,
						fetchModels: async () => {
							const wire = provider.modelsRequest();
							const headers: Record<string, string> = { ...wire.headers };
							if (provider.credential !== null) {
								const key = await deps.credentials.read(provider.credential);
								if (key === null) throw new Error("no key");
								headers.Authorization = `Bearer ${key.trim()}`;
							}
							const response = await deps.fetch(wire.url, { method: "GET", headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
							const text = await response.text();
							let json: unknown = null;
							try {
								json = JSON.parse(text);
							} catch {
								json = null;
							}
							return { status: response.status, json };
						},
					})),
				);
			} catch (error) {
				// A transport error says nothing of the model: unknown, never a failure of the setup.
				checks.push({ name: checkName(provider, "models"), status: "unknown", detail: errorText(error).slice(0, 150) });
			}
		}
		return checks;
	};

	const getCapabilities: AgentAdapter["getCapabilities"] = async (): Promise<AdapterCapabilities> => {
		const checks = await validateEnvironment();
		const core = [checkName(provider, "key"), checkName(provider, "api-call"), "common.git", "common.disk", "common.clock"];
		const ready = core.every((name) => checks.find((check) => check.name === name)?.status === "pass") && checks.every((check) => check.status !== "fail");
		const declared = [...DECLARED.roles, ...DECLARED.kinds, "cancel"];
		const verified = ready ? declared : [];
		return {
			roles: [...DECLARED.roles],
			tools: [...DECLARED.tools],
			kinds: [...DECLARED.kinds],
			resume: false,
			cancel: true,
			usage: "reported",
			verified,
			unverified: declared.filter((name) => !verified.includes(name)),
		};
	};

	// ---------------------------------------------------------------- run lookup

	const lookup = async (store: ExecutionStore, executionId: string): Promise<{ kind: "none" } | { kind: "live"; launchId: string }> => {
		const state = await store.classify();
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		const probeOf = async (): Promise<{ launchId: string; alive: boolean } | null> => {
			try {
				return await deps.launcher.probe(executionId);
			} catch (error) {
				throw new AdapterError("Unclear", `the raf exec records cannot be read: ${errorText(error)}`);
			}
		};
		if (state.state === "not-started") {
			const probe = await probeOf();
			if (probe === null || !probe.alive) return { kind: "none" };
			await store.writeLaunchId(probe.launchId);
			return { kind: "live", launchId: probe.launchId };
		}
		const stored = await store.readLaunchId();
		if (stored !== null) return { kind: "live", launchId: stored };
		const probe = await probeOf();
		if (probe === null) throw new AdapterError("Unclear", "a run exists in the folder but no launch id is known");
		await store.writeLaunchId(probe.launchId);
		return { kind: "live", launchId: probe.launchId };
	};

	const readJson = async <T>(file: string, parse: (value: unknown) => T | null): Promise<Found<T>> => {
		let text: string;
		try {
			text = await fs.readFile(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
			throw new AdapterError("Unclear", `${path.basename(file)} cannot be read: ${errorText(error).slice(0, 120)}`);
		}
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			throw new AdapterError("Unclear", `${path.basename(file)} is not JSON`);
		}
		const value = parse(json);
		if (value === null) throw new AdapterError("Unclear", `${path.basename(file)} is not what api-call writes`);
		return { kind: "ok", value };
	};

	const readRecord = async (files: ApiFiles): Promise<RunRecord | null> => {
		const found = await readJson<RunRecord>(files.run, (value) => {
			if (typeof value !== "object" || value === null) return null;
			const record = value as Partial<RunRecord>;
			if (typeof record.model !== "string" || typeof record.role !== "string" || typeof record.maxOutputTokens !== "number") return null;
			return {
				role: record.role as RunRole,
				agentId: String(record.agentId ?? ""),
				model: record.model,
				inputTokens: Number(record.inputTokens ?? 0),
				maxOutputTokens: record.maxOutputTokens,
				worstCaseCost: Number(record.worstCaseCost ?? 0),
				allowance: record.allowance ?? null,
				priceTableVersion: record.priceTableVersion ?? null,
			};
		}).catch(() => ({ kind: "absent" }) as Found<RunRecord>);
		return found.kind === "ok" ? found.value : null;
	};

	const readFacts = async (files: ApiFiles, endNote: string): Promise<OutcomeFacts> => {
		const response = await readJson(files.response, (value) => {
			const parsed = ApiResponseSchema.safeParse(value);
			return parsed.success ? parsed.data : null;
		});
		const failure = await readJson(files.failure, (value) => {
			const parsed = ApiFailureFileSchema.safeParse(value);
			return parsed.success ? parsed.data : null;
		});
		const sent = await readJson(files.sent, (value) => (SentSchema.safeParse(value).success ? true : null));
		return { response: response.kind === "ok" ? response.value : null, failure: failure.kind === "ok" ? failure.value : null, sent: sent.kind === "ok", endNote };
	};

	// ---------------------------------------------------------------- start

	/** The one place that builds what is sent: the texts, the secret scan, the pre-flight. Nothing is written before it all passed. */
	const prepare = async (input: ReturnType<typeof StartInputSchema.parse>, role: ApiRole): Promise<{ request: ApiRequest; record: RunRecord }> => {
		const row = rowOf(input.model);
		if (row === null) {
			throw new AdapterError("EnvironmentFailed", `${input.model} has no row in the price table of the machine settings: a call with an unknown price is never made`);
		}
		let diff: string | null = null;
		if (role === "review") {
			const baseRef = sectionBody(input.prompt, "base_ref");
			if (baseRef === null) throw new AdapterError("BadInput", 'a review needs the section "Base ref" in its task data: there is nothing to make the diff against');
			if (!BASE_REF.test(baseRef)) throw new AdapterError("BadInput", "the base ref is not a ref name");
			const made = await deps.reviewDiff.diff({ worktreePath: path.resolve(input.worktreePath), baseRef, repositoryUrl: input.repositoryUrl, maxBytes: settings.maxDiffBytes });
			if (made.kind === "too_large") {
				throw new AdapterError("BadInput", `the diff is ${made.bytes} bytes, over the ${settings.maxDiffBytes} this machine sends: a review of part of a change is not made`);
			}
			diff = made.diff;
		}
		const system = systemText(role);
		const user = userText(input.prompt, diff);
		// A secret in what goes out refuses the send. Never masked: a masked payload would be a different change reviewed under the same verdict.
		const hit = findSecret(`${system}\n${user}`);
		if (hit !== null) throw new AdapterError("BadInput", `the text to send matches the secret pattern ${hit}; nothing was sent, and nothing is masked`);

		const bytes = Buffer.byteLength(system, "utf8") + Buffer.byteLength(user, "utf8");
		const allowance: Allowance | null = input.allowance ?? null;
		// A free provider reserves nothing and has no allowance to fit (its prices are zero); a priced one must fit it.
		const planned = preflight({ bytes, bytesPerToken: settings.bytesPerToken, minOutputTokens: settings.minOutputTokens, row, allowance: provider.billing === "priced" ? (allowance ?? undefined) : undefined });
		const wire = provider.chatRequest({ model: input.model, system, user, maxOutputTokens: planned.maxOutputTokens });
		const request = ApiRequestSchema.parse({
			url: wire.url,
			method: wire.method,
			headers: wire.headers,
			auth: provider.credential === null ? null : { credential: provider.credential },
			body: wire.body,
			maxResponseBytes: settings.maxResponseBytes,
		});
		return {
			request,
			record: {
				role: input.role,
				agentId: input.agentId,
				model: input.model,
				inputTokens: planned.inputTokens,
				maxOutputTokens: planned.maxOutputTokens,
				worstCaseCost: provider.billing === "free" ? 0 : planned.worstCaseCost,
				allowance,
				priceTableVersion: provider.prices?.version ?? null,
			},
		};
	};

	const launchSpec = (store: ExecutionStore, input: ReturnType<typeof StartInputSchema.parse>): LaunchSpec => ({
		executionId: input.executionId,
		command: settings.nodePath,
		args: [
			settings.apiCallScriptPath,
			"--execution-dir",
			store.dir,
			"--timeout-seconds",
			String(input.maxSeconds),
			...(settings.credentials === null || provider.credential === null ? [] : ["--credentials-prefix", settings.credentials.prefix, "--credentials-script", settings.credentials.scriptPath]),
		],
		cwd: store.dir,
		// Constants only: no name is copied from the parent, and the key is never in an environment (security.md).
		env: {},
		envAllow: [],
		maxSeconds: input.maxSeconds,
	});

	const startLocked = async (input: ReturnType<typeof StartInputSchema.parse>, role: ApiRole): Promise<StartResult> => {
		const store = folderOf(input.executionId);
		const existing = await lookup(store, input.executionId);
		if (existing.kind === "live") return { launchId: existing.launchId, profileRights: [], droppedRights: [] };

		const checks = await localChecks(input.model);
		const bad = checks.filter((check) => check.status === "fail" || (check.status !== "pass" && REQUIRED().includes(check.name)));
		if (bad.length > 0) throw new AdapterError("EnvironmentFailed", `environment checks not passed: ${bad.map((check) => `${check.name} (${check.status}${check.detail ? `: ${check.detail}` : ""})`).join("; ")}`);

		const { request, record } = await prepare(input, role);
		const files = apiFiles(store.dir);
		// The files are written through the folder's ledger: run.json, written last, records the identity of the folder and of every file, and
		// `cleanup` removes exactly those by identity (deploy/owned-write.ts). The request holds the task text as data and the credential's NAME.
		const folder = await OwnedFolder.create(files.folder, path.basename(files.run));
		await folder.write(path.basename(files.request), JSON.stringify(request));
		await folder.writeLedger(record);
		// The intent is written last and before the launch: a crash before it leaves nothing the runner could start from, a crash after it is
		// found by `lookup` through the launcher's records, never by a second start.
		await store.writeSpec(launchSpec(store, input));
		const launchId = await deps.launcher.launch(input.executionId);
		await store.writeLaunchId(launchId);
		return { launchId, profileRights: [], droppedRights: [] };
	};

	const start: AgentAdapter["start"] = async (raw: StartInput): Promise<StartResult> => {
		const parsed = StartInputSchema.safeParse(raw);
		if (!parsed.success) throw new AdapterError("BadInput", `invalid start input: ${parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		const input = parsed.data;
		// The role ceiling, layer 2: an API model has no channel to write into a worktree, so it is never started as an implementer, whatever routing said.
		if (!isApiRole(input.role)) throw new AdapterError("PermissionDenied", `a model API serves ${API_ROLES.join(", ")} only; it has no tools, so it cannot run as ${input.role}`);
		if (!EXECUTION_ID.test(input.executionId)) throw new AdapterError("BadInput", "the execution id is not a valid folder name");
		if (!MODEL.test(input.model)) throw new AdapterError("BadInput", "the model name is not valid");
		if (!path.isAbsolute(input.worktreePath)) throw new AdapterError("BadInput", "the worktree path must be absolute");
		const role: ApiRole = input.role;
		return serial(input.executionId, () => startLocked(input, role));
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
			case "died": {
				// A runner that died after the request was sent is not safe to run again: the request may have been served.
				try {
					return (await readFacts(apiFiles(store.dir), "")).sent ? "unclear" : "died";
				} catch {
					return "unclear";
				}
			}
			case "unclear":
				return "unclear";
			case "not-started": {
				try {
					const probe = await deps.launcher.probe(executionId);
					return probe !== null && probe.alive ? "attach" : "start";
				} catch {
					return "unclear";
				}
			}
		}
	};

	const usageOf = (record: RunRecord | null, run: MappedRun | null, startedAt: string | null, endedAt: string | null): UsageReport => {
		const end = endedAt === null ? clock.now() : new Date(endedAt);
		const begin = startedAt === null ? null : new Date(startedAt);
		const wall = begin === null || Number.isNaN(begin.getTime()) || Number.isNaN(end.getTime()) ? null : Math.max(0, (end.getTime() - begin.getTime()) / 1000);
		const base = { provider: provider.id, model: record?.model ?? null, startedAt, endedAt, wallSeconds: wall };
		const none: UsageReport = { ...base, source: "estimated" };
		if (record === null || run === null) return none;
		const row = rowOf(record.model);
		const free = provider.billing === "free";
		const priced = (tokensIn: number, tokensOut: number): number => (free || row === null ? 0 : (tokensIn * row.inputPerMillionTokens + tokensOut * row.outputPerMillionTokens) / 1_000_000);
		const version = record.priceTableVersion === null ? {} : { priceTableVersion: record.priceTableVersion };
		const spend: Spend = run.spend;
		switch (spend.kind) {
			// The provider turned the request away before it did any work, or nothing left this machine: a known zero, not an unknown one.
			case "none":
				return { ...base, source: "estimated", tokensIn: 0, tokensOut: 0, costEstimate: 0, ...version };
			// A failure on the provider's side: whether it billed is not known, so no figure is made up (unmeasured, never zero).
			case "unknown":
				return none;
			case "reported":
				return { ...base, source: "reported", tokensIn: spend.tokensIn, tokensOut: spend.tokensOut, costEstimate: priced(spend.tokensIn, spend.tokensOut), ...version };
			// The worst case: the run's whole allowance when it had one (the reservation the run held), else what the call could have cost at most.
			case "worst": {
				const tokensTotal = record.allowance?.tokens ?? record.inputTokens + record.maxOutputTokens;
				const tokensOut = Math.max(record.maxOutputTokens, tokensTotal - record.inputTokens);
				const cost = free ? 0 : (record.allowance?.cost ?? record.worstCaseCost);
				return { ...base, source: "estimated", tokensIn: record.inputTokens, tokensOut, costEstimate: cost, ...version };
			}
		}
	};

	const endNoteOf = async (store: ExecutionStore, state: Awaited<ReturnType<ExecutionStore["classify"]>>): Promise<string> => {
		if (state.state === "died") return "the runner's process is gone and left no exit file";
		if (state.state !== "finished") return "no end recorded";
		const stderrSize = await store.outputSize("stderr");
		const tail = stderrSize === 0 ? null : await store.readOutput("stderr", Math.max(0, stderrSize - STDERR_TAIL_BYTES), STDERR_TAIL_BYTES);
		return `${state.exit.reason}, exit code ${state.exit.exitCode ?? "none"}${tail !== null && tail.kind === "ok" ? `: ${tail.bytes.toString("utf8")}` : ""}`;
	};

	const getStatus: AgentAdapter["getStatus"] = async (executionId): Promise<RunStatus> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		if (state.state === "not-started" && (await store.readSpec()).kind !== "ok") throw new AdapterError("BadInput", `no run ${executionId}: start it first`);
		const mapped: RunState = state.state === "not-started" ? "starting" : state.state === "running" ? "running" : state.state === "finished" ? "exited" : "lost";
		const files = apiFiles(store.dir);
		const record = await readRecord(files);
		const marker = await store.readMarker();
		const startedAt = marker.kind === "ok" ? marker.value.startedAt : null;
		// While the request is out, the run has reported nothing (a worst case here would stop it at once, as it equals the allowance).
		let run: MappedRun | null = null;
		let endedAt: string | null = null;
		if (record !== null && (state.state === "finished" || state.state === "died")) {
			endedAt = state.state === "finished" ? state.exit.endedAt : null;
			run = mapApiRun({ role: record.role, provider, facts: await readFacts(files, ""), maxOutputTokens: record.maxOutputTokens, now: clock.now() });
		}
		return { state: mapped, outputBytes: await store.outputSize("stdout"), usage: usageOf(record, run, startedAt, endedAt), lastOutputAt: (await store.outputModifiedAt("stdout"))?.toISOString() ?? null };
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
		await store.requestStop("cancel");
		const launchId = await store.readLaunchId();
		if (launchId !== null) await deps.launcher.stop(launchId).catch(() => undefined);
		if (await waitForEnd(store, executionId, CANCEL_GRACE_MS)) return { endConfirmed: true };
		const state = await store.classify();
		const leader = (await store.unitLeader()) ?? (state.state === "running" ? { pid: state.marker.pid, createdAt: state.marker.createdAt } : null);
		if (leader !== null) await deps.killer.killTree(leader).catch(() => undefined);
		return { endConfirmed: await waitForEnd(store, executionId, CANCEL_AFTER_KILL_MS) };
	};

	// ---------------------------------------------------------------- collect and cleanup

	const collectResult: AgentAdapter["collectResult"] = async (executionId): Promise<CollectedRun> => {
		const store = folderOf(executionId);
		const files = apiFiles(store.dir);
		const state = await store.classify();
		const record = await readRecord(files);
		if (record === null) throw new AdapterError("Unclear", "the run record of the adapter is missing or unreadable");
		const marker = await store.readMarker();
		const startedAt = marker.kind === "ok" ? marker.value.startedAt : null;
		switch (state.state) {
			case "not-started":
				throw new AdapterError("BadInput", "the run never started: there is nothing to collect");
			case "running":
				throw new AdapterError("BadInput", "the run is still alive: wait for its end before collecting");
			case "unclear": {
				// The folder cannot be read, so what was sent is not known: the worst case is counted.
				const run: MappedRun = { outcome: { status: "unclear", reason: `the execution folder cannot be read: ${state.reason}`.slice(0, 400) }, spend: { kind: "worst" } };
				return { outcome: run.outcome, usage: usageOf(record, run, startedAt, null) };
			}
			case "died":
			case "finished": {
				const facts = await readFacts(files, await endNoteOf(store, state));
				const run = mapApiRun({ role: record.role, provider, facts, maxOutputTokens: record.maxOutputTokens, now: clock.now() });
				return { outcome: run.outcome, usage: usageOf(record, run, startedAt, state.state === "finished" ? state.exit.endedAt : null) };
			}
		}
	};

	const cleanup: AgentAdapter["cleanup"] = async (executionId): Promise<void> => {
		const store = folderOf(executionId);
		const state = await store.classify();
		if (state.state === "running") throw new AdapterError("BadInput", "the run is still alive: cancel it before cleanup");
		if (state.state === "unclear") throw new AdapterError("Unclear", `the execution folder cannot be read: ${state.reason}`);
		// Only the adapter's own folder inside the execution folder; the runner's files and the answer files of api-call go with the execution folder.
		const files = apiFiles(store.dir);
		const problems = await OwnedFolder.remove(files.folder, path.basename(files.run));
		if (problems.length > 0) throw new AdapterError("EnvironmentFailed", `the adapter folder could not be removed: ${problems.join("; ").slice(0, 400)}`);
	};

	return { getCapabilities, validateEnvironment, start, attach, getStatus, streamOutput, cancel, collectResult, cleanup };
}
