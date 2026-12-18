// Machine settings of the executor, read from `<factory root>/worker.json` (modules.md "Executor start contract"). Only
// facts of this machine live here: where things are, which repositories and remotes the worker may talk to, timings of its own
// loops. Nothing here is a secret: the API token, the Temporal client certificate and key and the Git credentials are in the
// Windows credential store (credentials.ts) and are read by name.
import * as path from "node:path";
import { z } from "zod";

import { GeneratorsSchema } from "../adapters/comfyui/settings.ts";

/** Default interval of the heartbeat to the API; the time an API call may last is derived from it (client.ts `callTimeoutOf`). */
export const DEFAULT_HEARTBEAT_MS = 15_000;

const absolute = z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path");
const machineId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u, "a machine id is a plain name");

export const RepositorySchema = z.object({
	/** The repository URL the server names in PrepareWorkspace (`task.repositoryUrl`); the lookup key. */
	url: z.string().min(1),
	/** The registered local repository (its top-level directory). */
	path: absolute,
	/** Remote name -> URL the worker pushes to; the repository's own `remote.*.url` is never trusted. */
	remotes: z.record(z.string().min(1), z.string().min(1)),
	/** Remote used by cleanup's "is it published" check. */
	defaultTarget: z.string().min(1).default("origin"),
});
export type RepositorySetting = z.output<typeof RepositorySchema>;

export const WorkerSettingsSchema = z.object({
	machineId,
	name: z.string().min(1),
	platform: z.string().min(1).default(process.platform === "win32" ? "windows" : process.platform),
	/** The API over loopback or through the proxy (`https://<name>:8443`). */
	api: z.object({ baseUrl: z.string().url() }),
	temporal: z.object({
		/** The proxy's Temporal listener (`<name>:7234`) with mutual TLS; plaintext only for a loopback test server. */
		address: z.string().min(1),
		namespace: z.string().min(1).default("default"),
		tls: z
			.object({
				/** `ca.crt`: the public half, a file. The client key and certificate are never files of the worker. */
				caFile: absolute,
				/** Certificate name to check when the address is a LAN address (`proxy-certs server --names`). */
				serverName: z.string().min(1).optional(),
			})
			.nullable(),
	}),
	credentials: z.object({
		/** Prefix of every credential target of this factory: `<prefix>/<name>`. */
		prefix: z.string().min(1).default("AgentFactory"),
		/** The PowerShell program of the credential store (credential-store.ps1 of the release). */
		scriptPath: absolute.optional(),
	}),
	/** Home of Rig (`~/.raf`) and the older `~/.agent-rig`: where `raf exec` keeps its run records. */
	rafHomes: z.array(absolute).min(1),
	/** `node`, an absolute path: the runner and the hook run on the worker's own runtime. */
	nodePath: absolute.default(process.execPath),
	worktreesRoot: absolute,
	/**
	 * The GitHub command line (`gh`), an absolute path: PublishArtifacts opens the pull request of a GitHub remote with it.
	 * Null: this machine cannot open one, and publishing a branch of a GitHub remote is refused rather than half done.
	 */
	ghPath: absolute.nullable().default(null),
	repositories: z.array(RepositorySchema).min(1),
	/** The settings of the two adapters; `executionsRoot` is the worker's own and cannot be overridden. */
	claude: z.record(z.string(), z.unknown()).nullable().default(null),
	codex: z.record(z.string(), z.unknown()).nullable().default(null),
	/** The OpenAI adapter (adapters/openai): the address, the price table (a source for every number) and the limits of what a call sends. The key is the credential `openai-key`, never a setting. */
	openai: z.record(z.string(), z.unknown()).nullable().default(null),
	/** The generators of this machine (image makers such as ComfyUI): where they are, how they are started, and their presets (agent-adapters.md). */
	generators: GeneratorsSchema.default({ comfyui: null }),
	/** Separate native decision role: no repository, tools, or coding-job supervisor. All model choices are explicit owner configuration. */
	chiefEngineerCodex: z.object({
		codexPath: absolute,
		rigPath: absolute,
		modelsCachePath: absolute,
		allowedModels: z.array(z.string().min(1)).min(1),
		model: z.string().min(1),
	}).nullable().default(null),
	/** How often MonitorExecution looks at a run. Estimate: a coding run lasts minutes, a 2 s look costs one folder read. */
	monitorPollMs: z.number().int().positive().default(2000),
	/** How often the executor looks for `executor.stop` (the stop contract allows 10 s; half of it leaves room to close). */
	stopPollMs: z.number().int().positive().default(1000),
	/** Heartbeat to the API. api.md leaves the interval to settings; the liveness schedule marks a machine silent after a few missed ones. */
	heartbeatMs: z.number().int().positive().default(DEFAULT_HEARTBEAT_MS),
	/** Time limit of one automated check (RunAutomatedChecks) when the brief gives none. */
	checkTimeoutSeconds: z.number().positive().default(1800),
	/** Run a check heartbeat this often (temporal.md: the SDK throttles to 0.8 x the heartbeat timeout; `act.*.H` is above it). */
	checkHeartbeatMs: z.number().int().positive().default(5000),
});

export type WorkerSettings = z.output<typeof WorkerSettingsSchema>;
export type WorkerSettingsInput = z.input<typeof WorkerSettingsSchema>;

export const parseWorkerSettings = (input: unknown): WorkerSettings => WorkerSettingsSchema.parse(input);

/** The files under the factory root (`<root>/...`): one place that names them. */
export interface FactoryLayout {
	readonly root: string;
	readonly executions: string;
	readonly stop: string;
	readonly settings: string;
	/** Activity results by idempotency key, and the worktree ledger. */
	readonly results: string;
	readonly ledger: string;
	readonly checks: string;
	/** The shell repository of the remote Git calls (git/hardening.ts `runRemoteGit`): written by the worker alone. */
	readonly seal: string;
	/** The GitHub command line's own config folder (pull-requests.ts): not the owner's login, only the worker's. */
	readonly gh: string;
}

export const layoutOf = (root: string): FactoryLayout => ({
	root,
	executions: path.join(root, "executions"),
	stop: path.join(root, "executor.stop"),
	settings: path.join(root, "worker.json"),
	results: path.join(root, "worker", "results"),
	ledger: path.join(root, "worker", "ledger"),
	checks: path.join(root, "worker", "checks"),
	seal: path.join(root, "worker", "git-seal"),
	gh: path.join(root, "worker", "gh"),
});
