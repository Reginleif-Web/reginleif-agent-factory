// Assembly of one machine: the settings, the API client, the runner wiring, the two adapters, the gated Git, the ledger and the
// result store, into the `MachineDeps` the activities stand on. Production passes nothing but settings and credentials; a test
// passes ports (a launcher over a detached runner process, scripted adapters, a fake API) and gets the same activities.
import { Context } from "@temporalio/activity";

import { systemClock, nodeCommandRunner, freeDiskBytes } from "../adapters/node-ports.ts";
import type { AgentAdapter, Clock, CommandRunner } from "../adapters/api.ts";
import { createClaudeAdapter } from "../adapters/claude/index.ts";
import { createApiModelAdapter } from "../adapters/api-model/index.ts";
import { createCodexAdapter, createCodexRunClient, createGitHubVisibility, parseCodexSettings } from "../adapters/codex/index.ts";
import { createOpenAiProvider } from "../adapters/openai/index.ts";
import type { Provider } from "../contracts/providers.ts";
import type { ProcessKiller, RunnerLauncher } from "../adapters/runner-boundary.ts";
import { systemProcessControl, systemProcessTable, type ProcessControl, type ProcessTable } from "../runner/identity.ts";
import type { ActivityRuntime, CheckRunner, MachineDeps } from "./activities/deps.ts";
import { createCheckRunner } from "./check-runner.ts";
import { createGpuService, type GpuService } from "./gpu.ts";
import { callTimeoutOf, createWorkerApi, type WorkerApi } from "./client.ts";
import { CREDENTIAL_API_TOKEN, knownSecretValues, type CredentialStore } from "./credentials.ts";
import { branchUrl, createGitOps } from "./git-ops.ts";
import { createGatedGit, createGitGate, type GitOps } from "./git-gate.ts";
import { createGitHubPullRequests, type PullRequests } from "./pull-requests.ts";
import type { RecoveryPorts } from "./recovery.ts";
import { claudeSettingsFor, launcherFor } from "./claude-wiring.ts";
import { openAiSettingsFor } from "./openai-wiring.ts";
import { createReviewDiffSource } from "./review-diff.ts";
import { createProcessKiller, openExecutionStore } from "./runner-wiring.ts";
import { assertNotUnderSystemTemp } from "./git/system-temp.ts";
import { layoutOf, type FactoryLayout, type WorkerSettings } from "./settings.ts";
import { createLedger, createResultStore, type ResultStore } from "./state.ts";

/** What a test replaces. Every field has a production default built from the settings. */
export interface MachinePorts {
	readonly credentials: CredentialStore;
	readonly fetch?: typeof fetch;
	/** The OpenAI adapter's own `fetch` (the model list check); production: the global one. A test hands a fake server's. */
	readonly openaiFetch?: typeof fetch;
	readonly api?: WorkerApi;
	readonly launcher?: RunnerLauncher;
	readonly killer?: ProcessKiller;
	readonly adapters?: Readonly<Partial<Record<Provider, AgentAdapter>>>;
	readonly gitOps?: GitOps;
	/** The pull request of a published branch; production opens it with the GitHub command line of the settings. */
	readonly pullRequests?: PullRequests;
	readonly table?: ProcessTable;
	readonly control?: ProcessControl;
	readonly clock?: Clock;
	readonly commands?: CommandRunner;
	readonly runCheck?: CheckRunner;
	/** Where activity results by key are kept; a test hands a store of its own to model a restart that lost the answer but not the run. */
	readonly results?: ResultStore;
	readonly runtime?: () => ActivityRuntime;
	/** Waits between the polls that verify a kill; tests pass an immediate one. */
	readonly wait?: (ms: number) => Promise<void>;
	readonly processEnv?: Readonly<Record<string, string | undefined>>;
	/** System temp roots the work root and every worktree must stay out of; production: `systemTempRoots()`. A test whose folders are under os.tmpdir() and runs no agent passes `[]`. */
	readonly tempRoots?: readonly string[];
	/** The generators of this machine (ComfyUI); production builds them from `generators` of the settings, a test hands a service over a fake ComfyUI. */
	readonly gpu?: GpuService | null;
}

export interface Machine {
	readonly deps: MachineDeps;
	readonly layout: FactoryLayout;
	readonly api: WorkerApi;
	readonly recovery: RecoveryPorts;
	/** The adapters that are set up on this machine, by provider. */
	readonly adapters: Readonly<Partial<Record<Provider, AgentAdapter>>>;
	/** Records the server time of a heartbeat answer, for the adapters' clock check. */
	noteServerTime(serverTime: Date): void;
}

/** The activity context of Temporal as the activities' port. */
export const temporalRuntime = (): ActivityRuntime => {
	const context = Context.current();
	return { heartbeat: (details) => context.heartbeat(details), signal: context.cancellationSignal, previousDetails: () => context.info.heartbeatDetails as unknown };
};

const knownSecretsOf = (store: CredentialStore, settings: WorkerSettings, env: Readonly<Record<string, string | undefined>>): Promise<string[]> =>
	knownSecretValues(store, settings.repositories.flatMap((repository) => [repository.url, ...Object.values(repository.remotes)]), env);

const errorText =(error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createMachine(options: { readonly settings: WorkerSettings; readonly factoryRoot: string; readonly releaseDir: string; readonly version: string }, ports: MachinePorts): Machine {
	const { settings } = options;
	// The work root of the agents' worktrees (system-temp.ts): refused at start, before anything is built on it.
	assertNotUnderSystemTemp(settings.worktreesRoot, "the worktrees root (worktreesRoot of worker.json)", ports.tempRoots);
	const layout = layoutOf(options.factoryRoot);
	const table = ports.table ?? systemProcessTable;
	const control = ports.control ?? systemProcessControl;
	const clock = ports.clock ?? systemClock;
	const commands = ports.commands ?? nodeCommandRunner;
	const open = (executionId: string) => openExecutionStore(layout.executions, executionId, table);

	const api =
		ports.api ??
		createWorkerApi({
			baseUrl: settings.api.baseUrl,
			token: async () => {
				const token = await ports.credentials.read(CREDENTIAL_API_TOKEN);
				if (token === null) throw new Error("the worker token is not in the credential store");
				return token;
			},
			fetch: ports.fetch,
			callTimeoutMs: callTimeoutOf(settings.heartbeatMs),
		});

	let workerId: string | null = null;
	let serverTime: { readonly server: Date; readonly seenAt: number } | null = null;
	const noteServerTime = (server: Date): void => {
		serverTime = { server, seenAt: Date.now() };
	};
	const serverNow = async (): Promise<Date> => {
		if (serverTime === null) {
			if (workerId === null) throw new Error("the machine is not registered yet: the server time is unknown");
			noteServerTime((await api.heartbeat(workerId, [])).serverTime);
		}
		const known = serverTime as unknown as { server: Date; seenAt: number };
		return new Date(known.server.getTime() + (Date.now() - known.seenAt));
	};

	const launcher: RunnerLauncher = ports.launcher ?? launcherFor(settings, layout, options.releaseDir);
	const killer = ports.killer ?? createProcessKiller(table, control);

	const adapters: Partial<Record<Provider, AgentAdapter>> = { ...ports.adapters };
	if (ports.adapters === undefined) {
		const claude = claudeSettingsFor(settings, layout, options.releaseDir);
		if (claude !== null) {
			adapters.claude = createClaudeAdapter({ settings: claude, openFolder: open, launcher, killer, commands, clock, serverTime: serverNow, freeDiskBytes });
		}
		if (settings.codex !== null) {
			const codex = parseCodexSettings({ ...settings.codex, executionsRoot: layout.executions });
			adapters.codex = createCodexAdapter({
				settings: codex,
				openFolder: open,
				client: createCodexRunClient({ commands, settings: codex }),
				visibility: createGitHubVisibility({ commands, repositories: settings.repositories, ghPath: codex.ghPath }),
				commands,
				clock,
				serverTime: serverNow,
				freeDiskBytes,
			});
		}
		const openai = openAiSettingsFor(settings, layout, options.releaseDir);
		if (openai !== null) {
			adapters.openai = createApiModelAdapter({
				provider: createOpenAiProvider(openai.provider),
				settings: openai.core,
				openFolder: open,
				launcher,
				killer,
				commands,
				clock,
				serverTime: serverNow,
				freeDiskBytes,
				credentials: ports.credentials,
				fetch: ports.openaiFetch ?? fetch,
				reviewDiff: createReviewDiffSource({ repositories: settings.repositories, worktreesRoot: settings.worktreesRoot, sealRoot: layout.seal }),
			});
		}
	}

	const ledger = createLedger(layout.ledger);
	const results = ports.results ?? createResultStore(layout.results);
	const recovery: RecoveryPorts = { open, launcher, table, control, adapters };
	const gate = createGitGate({ ledger, recovery, wait: ports.wait });
	const ops = ports.gitOps ?? createGitOps({ repositories: settings.repositories, worktreesRoot: settings.worktreesRoot, sealRoot: layout.seal, credentials: ports.credentials, tempRoots: ports.tempRoots });
	const git = createGatedGit(ops, gate, ledger);
	const pullRequests = ports.pullRequests ?? createGitHubPullRequests({ ghPath: settings.ghPath, repositories: settings.repositories, credentials: ports.credentials, configDir: layout.gh });

	const gpu = ports.gpu === undefined ? createGpuService({ settings, layout, clock, table, control }, { ...(ports.fetch === undefined ? {} : { fetch: ports.fetch }) }) : ports.gpu;

	const capabilities = async (): Promise<Record<string, unknown>> => {
		const out: Record<string, unknown> = {};
		// `adapters` is what SelectAgent's hard filter "the adapter is available on an online machine" reads (control/routing.ts
		// workerRunsAdapter): the adapter types that answered. An adapter type is the provider's name; `providers` keeps the detail.
		const working: string[] = [];
		for (const [provider, adapter] of Object.entries(adapters)) {
			try {
				const caps = await adapter.getCapabilities();
				out[provider] = { roles: caps.roles, verified: caps.verified, unverified: caps.unverified, usage: caps.usage };
				working.push(provider);
			} catch (error) {
				out[provider] = { error: errorText(error).slice(0, 200) };
			}
		}
		// ComfyUI is a generator, not an agent: it is a capability of the machine only through the presets that passed their checks
		// (agent-adapters.md, "ComfyUI"). A server that is not running is no failure when the worker can start it.
		if (gpu !== null) {
			try {
				const environment = await gpu.environment();
				const verified = environment.presets.filter((preset) => preset.verified);
				out.comfyui = {
					roles: ["generator"],
					verified: verified.map((preset) => preset.id),
					unverified: environment.presets.filter((preset) => !preset.verified).map((preset) => preset.id),
					presets: environment.presets.map((preset) => ({ id: preset.id, vramGb: preset.vramGb, verified: preset.verified, failed: preset.checks.filter((check) => check.status === "fail").map((check) => `${check.name}: ${check.detail ?? "failed"}`.slice(0, 300)) })),
					checks: environment.checks.map((check) => ({ name: check.name, status: check.status, ...(check.detail === undefined ? {} : { detail: check.detail.slice(0, 300) }) })),
				};
				if (verified.length > 0) working.push("comfyui");
			} catch (error) {
				out.comfyui = { error: errorText(error).slice(0, 200) };
			}
		}
		return { adapters: working, providers: out };
	};

	const deps: MachineDeps = {
		settings,
		layout,
		api,
		git,
		pullRequests,
		gate,
		ledger,
		results,
		recovery,
		open,
		adapters,
		table,
		control,
		clock,
		commands,
		runtime: ports.runtime ?? temporalRuntime,
		runCheck: ports.runCheck ?? createCheckRunner(ports.processEnv ?? process.env),
		workerId: () => workerId,
		register: async () => {
			const registered = await api.register({ machineId: settings.machineId, name: settings.name, platform: settings.platform, capabilities: await capabilities(), version: options.version });
			workerId = registered.workerId;
			return { workerId: registered.workerId, status: registered.status };
		},
		branchUrl: (repoUrl, branch) => {
			const repository = settings.repositories.find((item) => item.url === repoUrl);
			return branchUrl(repository?.remotes[repository.defaultTarget] ?? repoUrl, branch);
		},
		version: options.version,
		...(gpu === null ? {} : { gpu }),
		knownSecrets: () => knownSecretsOf(ports.credentials, settings, ports.processEnv ?? process.env),
	};
	return { deps, layout, api, recovery, adapters, noteServerTime };
}
