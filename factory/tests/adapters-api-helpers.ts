// Shared test world of the API-model adapter tests: a disposable folder (mkdtemp, removed by `dispose`), the in-memory stand-in for the runner's
// execution folder of the Claude tests, a stand-in for the diff of a review, and an OpenAI provider whose numbers are invented for the tests.
// No real API is ever called, and nothing outside the disposable folder is touched.
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { AgentAdapter, StartInput } from "../adapters/api.ts";
import { createApiModelAdapter, type ReviewDiffSource } from "../adapters/api-model/adapter.ts";
import { apiFiles, type ApiResponse } from "../adapters/api-model/files.ts";
import { ApiModelSettingsSchema, type ApiModelSettings } from "../adapters/api-model/settings.ts";
import { createOpenAiProvider } from "../adapters/openai/provider.ts";
import { parseOpenAiSettings } from "../adapters/openai/settings.ts";
import type { ApiProvider } from "../adapters/api-model/provider.ts";
import { memoryCredentials } from "../worker/credentials.ts";
import { FakeClock, FakeCommands, FakeLauncher, MemoryStore } from "./adapters-claude-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

/** A key of OpenAI's shape. Every test that looks for it in a sink looks for the whole value and for its middle part. */
export const KEY = "sk-proj-CANARYa1B2c3D4e5F6g7H8i9J0kLmNoPqRsTu";
export const KEY_MIDDLE = "a1B2c3D4e5F6g7H8i9J0";

export const PRICES = {
	version: "test-prices-1",
	models: {
		// Invented for the tests: a price of 2 and 8 per million, 4000 answer tokens and a 100 000-token window.
		"model-a": { inputPerMillionTokens: 2, outputPerMillionTokens: 8, maxOutputTokens: 4000, contextTokens: 100_000, source: "test fixture: invented numbers" },
		"model-small": { inputPerMillionTokens: 2, outputPerMillionTokens: 8, maxOutputTokens: 4000, contextTokens: 3000, source: "test fixture: invented numbers" },
	},
};

/** A launcher whose records are per execution (the shared one answers every execution with the last launch). */
export class PerExecutionLauncher extends FakeLauncher {
	/** Executions whose `raf exec` run has ended. */
	readonly ended = new Set<string>();
	override async probe(executionId?: string): Promise<{ launchId: string; alive: boolean } | null> {
		this.probes += 1;
		if (this.probeFails) throw new Error("rig exec records unreadable");
		const index = this.launched.findIndex((item) => item.executionId === executionId);
		return index < 0 ? null : { launchId: `rig-run-${index + 1}`, alive: !this.ended.has(executionId ?? "") };
	}
}

export interface FakeDiff extends ReviewDiffSource {
	calls: { worktreePath: string; baseRef: string; repositoryUrl: string | undefined; maxBytes: number }[];
	next: Awaited<ReturnType<ReviewDiffSource["diff"]>>;
}

export interface ApiWorld {
	readonly root: string;
	readonly executionsRoot: string;
	readonly settings: ApiModelSettings;
	readonly provider: ApiProvider;
	readonly worktree: string;
	readonly stores: Map<string, MemoryStore>;
	readonly launcher: PerExecutionLauncher;
	readonly commands: FakeCommands;
	readonly clock: FakeClock;
	readonly credentials: ReturnType<typeof memoryCredentials>;
	readonly diff: FakeDiff;
	readonly adapter: AgentAdapter;
	store(executionId: string): MemoryStore;
	dispose(): Promise<void>;
}

const GIB = 1024 ** 3;

export interface ApiWorldOptions {
	readonly core?: Partial<Record<keyof ApiModelSettings, unknown>>;
	readonly openai?: Record<string, unknown>;
	readonly credentials?: Record<string, string>;
	readonly provider?: (provider: ApiProvider) => ApiProvider;
	readonly fetch?: typeof fetch;
}

export async function makeApiWorld(options: ApiWorldOptions = {}): Promise<ApiWorld> {
	const owned = await makeScratch("api-adapter-");
	const root = owned.path;
	const executionsRoot = path.join(root, "executions");
	const worktree = path.join(root, "worktrees", "review-1");
	await fs.mkdir(executionsRoot, { recursive: true });
	await fs.mkdir(worktree, { recursive: true });
	const apiCallScriptPath = path.join(root, "release", "api-call-main.ts");
	await fs.mkdir(path.dirname(apiCallScriptPath), { recursive: true });
	await fs.writeFile(apiCallScriptPath, "");
	const settings = ApiModelSettingsSchema.parse({
		nodePath: process.execPath,
		apiCallScriptPath,
		executionsRoot,
		credentials: { prefix: "TestFactory", scriptPath: path.join(root, "release", "credential-store.ps1") },
		minFreeGb: 5,
		maxClockSkewSeconds: 30,
		...options.core,
	});
	const base = createOpenAiProvider(parseOpenAiSettings({ baseUrl: "http://127.0.0.1:9", prices: PRICES, ...options.openai }));
	const provider = options.provider === undefined ? base : options.provider(base);
	const stores = new Map<string, MemoryStore>();
	const commands = new FakeCommands();
	const clock = new FakeClock();
	const launcher = new PerExecutionLauncher(stores);
	const credentials = memoryCredentials(options.credentials ?? { "openai-key": KEY });
	const diff: FakeDiff = {
		calls: [],
		next: { kind: "ok", diff: "diff --git a/src/double.ts b/src/double.ts\n+export const double = (n: number): number => n * 2;\n" },
		async diff(input) {
			diff.calls.push({ worktreePath: input.worktreePath, baseRef: input.baseRef, repositoryUrl: input.repositoryUrl, maxBytes: input.maxBytes });
			return diff.next;
		},
	};
	const world: ApiWorld = {
		root,
		executionsRoot,
		settings,
		provider,
		worktree,
		stores,
		launcher,
		commands,
		clock,
		credentials,
		diff,
		adapter: undefined as unknown as AgentAdapter,
		store: (executionId) => {
			let existing = stores.get(executionId);
			if (existing === undefined) {
				existing = new MemoryStore(path.join(executionsRoot, executionId));
				stores.set(executionId, existing);
			}
			return existing;
		},
		dispose: () => disposeScratch(owned),
	};
	(world as { adapter: AgentAdapter }).adapter = createApiModelAdapter({
		provider,
		settings,
		openFolder: (executionId) => world.store(executionId),
		launcher,
		killer: { killTree: async () => undefined },
		commands,
		clock,
		serverTime: async () => clock.now(),
		freeDiskBytes: async () => 100 * GIB,
		credentials,
		fetch: options.fetch ?? (async () => new Response("{}", { status: 500 })),
		reviewDiff: diff,
	});
	commands.answers.set("git --version", { code: 0, stdout: "git version 2.47.1.windows.1\n" });
	return world;
}

export const REVIEW_PROMPT = "Review the work of task 7.\n\n## Base ref (data)\nmain\n";

export const startInput = (world: ApiWorld, patch: Partial<StartInput> = {}): StartInput => ({
	executionId: "exec-1",
	role: "review",
	agentId: "agent-openai",
	worktreePath: world.worktree,
	prompt: REVIEW_PROMPT,
	model: "model-a",
	rights: [],
	maxSeconds: 600,
	extraNetworkHosts: [],
	repositoryUrl: "https://example.invalid/owner/repo.git",
	...patch,
});

/** The body of a chat completion as OpenAI answers it. */
export const chatBody = (text: string | null, extra: { usage?: { prompt_tokens: number; completion_tokens: number } | null; finish?: string; refusal?: string } = {}): string =>
	JSON.stringify({
		id: "chatcmpl-test",
		choices: [{ index: 0, message: { role: "assistant", content: text, ...(extra.refusal === undefined ? {} : { refusal: extra.refusal }) }, finish_reason: extra.finish ?? "stop" }],
		...(extra.usage === null ? {} : { usage: extra.usage ?? { prompt_tokens: 1200, completion_tokens: 300 } }),
	});

export const fenced = (value: unknown): string => `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

export const PASS_REVIEW = { verdict: "pass", findings: [] };

/** What `api-call` leaves when it has the answer. */
export async function writeAnswer(world: ApiWorld, executionId: string, answer: Partial<Extract<ApiResponse, { kind: "http" }>> & { body: string }): Promise<void> {
	const files = apiFiles(world.store(executionId).dir);
	const record: ApiResponse = { kind: "http", status: 200, headers: {}, tooLarge: false, receivedAt: "2026-01-10T11:58:00.000Z", ...answer };
	await fs.writeFile(files.sent, JSON.stringify({ at: "2026-01-10T11:57:00.000Z" }));
	await fs.writeFile(files.response, JSON.stringify(record));
}

export async function writeSent(world: ApiWorld, executionId: string): Promise<void> {
	await fs.writeFile(apiFiles(world.store(executionId).dir).sent, JSON.stringify({ at: "2026-01-10T11:57:00.000Z" }));
}

/** The files of a folder, relative and sorted, for "nothing was written outside". */
export async function listing(dir: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (current: string): Promise<void> => {
		for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) await walk(full);
			else out.push(path.relative(dir, full).replaceAll("\\", "/"));
		}
	};
	await walk(dir);
	return out.sort();
}

/** The text of every file under `dir` joined, for the canary scan. */
export async function everyText(dir: string): Promise<string> {
	const parts: string[] = [];
	for (const file of await listing(dir)) parts.push(await fs.readFile(path.join(dir, file), "utf8").catch(() => ""));
	return parts.join("\n");
}
