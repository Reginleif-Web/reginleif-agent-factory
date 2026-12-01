// The typed boundary between an adapter and the runner (agent-adapters.md, "The runner"; modules.md Phase 4).
// The adapter produces a `LaunchSpec` (the command line, the environment names, the execution folder inputs) and reads the
// execution folder back; the runner (factory/runner/, another branch) runs the command and writes everything else. Nothing
// here imports the runner: these are the shapes the adapter relies on, mirrored from runner/execution-folder.ts as it was on
// branch p4-runner when this package was written. When the branches merge, the mirrored types are replaced by imports and
// `ExecutionStore` is satisfied by the runner's `ExecutionFolder` plus `readLaunchId`, `writeLaunchId` and `outputModifiedAt`.

/** What the adapter writes as the intent: the command is built by the adapter, the runner only runs it. */
export interface LaunchSpec {
	readonly executionId: string;
	/** Absolute path of the program (never a bare name that the OS would resolve again). */
	readonly command: string;
	readonly args: readonly string[];
	/** The worktree of the run. */
	readonly cwd: string;
	/** Literal variables the adapter chooses to give the agent: constants of the adapter, never copied from a parent. */
	readonly env: Readonly<Record<string, string>>;
	/** Names copied from the runner's own environment on top of the runner's base allowlist. */
	readonly envAllow: readonly string[];
	/** `run.maxSeconds` of the settings snapshot: the runner stops the agent when it passes. */
	readonly maxSeconds: number;
}

export interface ProcessIdentity {
	readonly pid: number;
	readonly createdAt: string;
}

export interface RunnerMarker extends ProcessIdentity {
	readonly executionId: string;
	readonly startedAt: string;
}

export type EndReason = "exited" | "timeout" | "stopped" | "spawn-failed" | "spec-invalid";

export interface ExitRecord {
	readonly executionId: string;
	readonly reason: EndReason;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly endedAt: string;
	readonly detail?: string | undefined;
}

export type Read<T> =
	| { readonly kind: "ok"; readonly value: T }
	| { readonly kind: "absent" }
	| { readonly kind: "unreadable"; readonly error: string }
	| { readonly kind: "invalid"; readonly error: string };

export type StreamName = "stdout" | "stderr";

export type OutputRead =
	| { readonly kind: "ok"; readonly bytes: Buffer; readonly offset: number; readonly nextOffset: number; readonly size: number }
	| { readonly kind: "absent" }
	| { readonly kind: "unreadable"; readonly error: string };

/** The recovery lookup table: what the folder says about its execution right now (architecture.md, "Execution on the machine"). */
export type ExecutionState =
	| { readonly state: "not-started" }
	| { readonly state: "finished"; readonly exit: ExitRecord }
	| { readonly state: "running"; readonly marker: RunnerMarker }
	| { readonly state: "died"; readonly marker: RunnerMarker; readonly unit: unknown }
	| { readonly state: "unclear"; readonly reason: string };

/** The execution folder `~/.agent-rig/factory/executions/<execution_id>/` as the adapter uses it. */
export interface ExecutionStore {
	/** Absolute path of the folder. The adapter keeps its own files in the `claude/` subfolder only. */
	readonly dir: string;
	writeSpec(spec: LaunchSpec): Promise<void>;
	readSpec(): Promise<Read<LaunchSpec>>;
	readMarker(): Promise<Read<RunnerMarker>>;
	readExit(): Promise<Read<ExitRecord>>;
	readOutput(stream: StreamName, offset: number, maxBytes?: number): Promise<OutputRead>;
	outputSize(stream: StreamName): Promise<number>;
	/** Last write time of the stream, or null when there is none yet. */
	outputModifiedAt(stream: StreamName): Promise<Date | null>;
	/** Asks the runner to stop the agent; a repeat changes nothing. */
	requestStop(reason?: string): Promise<void>;
	classify(): Promise<ExecutionState>;
	/** Identity of the containment unit's leader; killing it by identity ends the whole unit. */
	unitLeader(): Promise<ProcessIdentity | null>;
	readLaunchId(): Promise<string | null>;
	writeLaunchId(launchId: string): Promise<void>;
}

/** Starts the runner inside `rig exec` (the one form of `rig exec` that runs a program is a shell script on its stdin). */
export interface RunnerLauncher {
	/** Starts the runner for the already written spec and returns the launch id (the `rig exec` run id). */
	launch(executionId: string): Promise<string>;
	/** Looks up a `rig exec` run started for this execution id (by the id in its recorded command); null when none. Throws when the records cannot be read. */
	probe(executionId: string): Promise<{ readonly launchId: string; readonly alive: boolean } | null>;
	/** `rig exec stop <launchId>`: a request, the runner decides the end. */
	stop(launchId: string): Promise<void>;
}

/** Kills a run's whole process tree by identity (pid plus creation time); a pid with another creation time is never touched. */
export interface ProcessKiller {
	killTree(identity: ProcessIdentity): Promise<void>;
}
