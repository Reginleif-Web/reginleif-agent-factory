// Everything the machine activities stand on, as ports: a test builds the same activities over real runner processes and
// scripted adapters, the executor builds them over the real adapters, Git and API.
import type { AgentAdapter, Clock, CommandRunner } from "../../adapters/api.ts";
import type { Provider } from "../../contracts/providers.ts";
import type { ExecutionStore } from "../../adapters/runner-boundary.ts";
import type { ProcessControl, ProcessTable } from "../../runner/identity.ts";
import type { ExecutionFolder } from "../../runner/execution-folder.ts";
import type { WorkerApi } from "../client.ts";
import type { GatedGit, GitGate } from "../git-gate.ts";
import type { GpuService } from "../gpu.ts";
import type { PullRequests } from "../pull-requests.ts";
import type { RecoveryPorts } from "../recovery.ts";
import type { FactoryLayout, WorkerSettings } from "../settings.ts";
import type { Ledger, ResultStore } from "../state.ts";

/** The running activity's own context: heartbeats, cancellation, and what the previous attempt heartbeated. */
export interface ActivityRuntime {
	heartbeat(details: unknown): void;
	/** Aborts when the server cancels the activity (it reaches the activity on a heartbeat only). */
	readonly signal: AbortSignal | undefined;
	previousDetails(): unknown;
}

/** One automated check as a program: no shell, an allowlisted environment, the worktree as its directory. */
export interface CheckRun {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly logPath: string;
	readonly timeoutMs: number;
	/** Called about every `heartbeatMs` while the program runs. */
	readonly onBeat: () => void;
	readonly heartbeatMs: number;
}
export type CheckExit = { readonly kind: "exited"; readonly code: number } | { readonly kind: "timeout" } | { readonly kind: "not-found" };
export type CheckRunner = (run: CheckRun) => Promise<CheckExit>;

export interface MachineDeps {
	readonly settings: WorkerSettings;
	readonly layout: FactoryLayout;
	readonly api: WorkerApi;
	readonly git: GatedGit;
	/** The pull request of a published branch (the GitHub command line, never a repository's config). */
	readonly pullRequests: PullRequests;
	readonly gate: GitGate;
	readonly ledger: Ledger;
	readonly results: ResultStore;
	readonly recovery: RecoveryPorts;
	readonly open: (executionId: string) => ExecutionStore & { readonly folder: ExecutionFolder };
	readonly adapters: Readonly<Partial<Record<Provider, AgentAdapter>>>;
	readonly table: ProcessTable;
	readonly control: ProcessControl;
	readonly clock: Clock;
	readonly commands: CommandRunner;
	readonly runtime: () => ActivityRuntime;
	readonly runCheck: CheckRunner;
	/** The id the server gave this machine at registration; null before the first one. */
	readonly workerId: () => string | null;
	readonly register: () => Promise<{ readonly workerId: string; readonly status: "online" | "outdated" }>;
	/** Where `branchUrlOf` points a published branch (the remote's own address). */
	readonly branchUrl: (repoUrl: string, branch: string) => string;
	readonly version: string;
	/** The generators of this machine (ComfyUI); undefined when `generators` of worker.json names none, and `RunGpuJob` then answers that the machine has none. */
	readonly gpu?: GpuService;
	/** Every secret value this machine holds (its tokens, credentials, the environment's secrets): cut out of a text artifact before upload (security.md T12). */
	readonly knownSecrets?: () => Promise<readonly string[]>;
}
