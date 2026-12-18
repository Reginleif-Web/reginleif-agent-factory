// The three ports the adapters left open (adapters/runner-boundary.ts), over the real runner of this release:
//   ExecutionStore  over ExecutionFolder (runner/execution-folder.ts) plus the launch id and the output's write time;
//   RunnerLauncher  over `raf exec` (the one form of `raf exec` that runs a program is a shell script on its stdin);
//   ProcessKiller   over the identity rule of runner/identity.ts (pid plus creation time, a recycled pid is never touched).
import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic } from "../deploy/owned-write.ts";
import { questionEnv } from "../adapters/node-ports.ts";
import { errorTail } from "../lib/process-output.ts";
import type { ExecutionState, ExecutionStore, LaunchSpec, ProcessIdentity, ProcessKiller, RunnerLauncher, StreamName } from "../adapters/runner-boundary.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { killReading, type ProcessControl, type ProcessTable } from "../runner/identity.ts";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const posix = (value: string): string => value.replace(/\\/gu, "/");

/** The file of the worker inside an execution folder that holds the `raf exec` run id. The runner's own files are never touched. */
export const LAUNCH_FILE = "launch.json";

export function openExecutionStore(executionsRoot: string, executionId: string, table: ProcessTable): ExecutionStore & { readonly folder: ExecutionFolder } {
	const folder = new ExecutionFolder(executionsRoot, executionId);
	const launchPath = join(folder.dir, LAUNCH_FILE);
	return {
		folder,
		dir: folder.dir,
		writeSpec: (spec: LaunchSpec) => folder.writeSpec({ ...spec, args: [...spec.args], envAllow: [...spec.envAllow], env: { ...spec.env } }),
		readSpec: () => folder.readSpec(),
		readMarker: () => folder.readMarker(),
		readExit: () => folder.readExit(),
		readOutput: (stream, offset, maxBytes) => folder.readOutput(stream, offset, maxBytes),
		outputSize: (stream) => folder.outputSize(stream),
		outputModifiedAt: async (stream: StreamName) => {
			try {
				return (await stat(folder.outputPath(stream))).mtime;
			} catch {
				return null;
			}
		},
		requestStop: (reason) => folder.requestStop(reason),
		classify: (): Promise<ExecutionState> => folder.classify(table),
		unitLeader: () => folder.unitLeader(),
		readLaunchId: async () => {
			try {
				const parsed: unknown = JSON.parse(await readFile(launchPath, "utf8"));
				const id = typeof parsed === "object" && parsed !== null ? (parsed as { launchId?: unknown }).launchId : undefined;
				return typeof id === "string" && id.length > 0 ? id : null;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
		writeLaunchId: async (launchId) => {
			await folder.ensureDir();
			await writeFileAtomic(launchPath, JSON.stringify({ launchId }));
		},
	};
}

export function createProcessKiller(table: ProcessTable, control: ProcessControl): ProcessKiller {
	return {
		async killTree(identity: ProcessIdentity): Promise<void> {
			const reading = await killReading(table, control, identity);
			// "not running" and "recycled" are both the wanted end (the process of this identity is gone); only a blind table is a failure.
			if (reading.outcome === "unreadable") throw new Error(`the process table cannot be read: the kill could not be checked: ${reading.error}`);
		},
	};
}

// ---------------------------------------------------------------------------------------------------------- raf exec

export interface RafCli {
	run(args: readonly string[], stdin?: string): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;
}

/** `raf` as a program with no shell and an allowlisted environment (the worker's own secrets are not in it). */
export function nodeRafCli(rafPath: string, timeoutMs = 30_000): RafCli {
	return {
		run: (args, stdin) =>
			new Promise((resolve) => {
				let stdout = "";
				let stderr = "";
				let done = false;
				const finish = (code: number): void => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve({ code, stdout, stderr });
				};
				const child = spawn(rafPath, [...args], { env: questionEnv(), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
				const timer = setTimeout(() => {
					stderr += "timed out";
					child.kill();
					finish(-1);
				}, timeoutMs);
				child.stdout.on("data", (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
				});
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.on("error", (error) => {
					stderr += error.message;
					finish(-1);
				});
				child.on("close", (code) => finish(code ?? -1));
				child.stdin.on("error", () => undefined);
				child.stdin.end(stdin ?? "");
			}),
	};
}

export interface RafLauncherOptions {
	readonly raf: RafCli;
	/** `node` that runs the runner. */
	readonly nodePath: string;
	/** `<release>/factory/runner/main.ts`. */
	readonly runnerMain: string;
	readonly executionsRoot: string;
	/** Working directory of the `raf exec` run (it must exist). */
	readonly cwd: string;
	/** `exec/` folders of Rig's data folders (`~/.raf/exec`, and the older one): where each run's `record.json` is. */
	readonly execDirs: readonly string[];
	readonly readText?: (path: string) => Promise<string>;
}

const quote = (value: string): string => `'${posix(value).replace(/'/gu, `'\\''`)}'`;

/** The command text of the run: the execution id stands in it, so the records can be searched by it (architecture.md, "The runner"). */
export function runnerScript(options: Pick<RafLauncherOptions, "nodePath" | "runnerMain" | "executionsRoot">, executionId: string): string {
	return `exec ${quote(options.nodePath)} ${quote(options.runnerMain)} --execution ${quote(executionId)} --root ${quote(options.executionsRoot)}\n`;
}

const needleOf = (executionId: string): string => `--execution ${quote(executionId)}`;

export function createRafLauncher(options: RafLauncherOptions): RunnerLauncher {
	const readText = options.readText ?? ((path: string) => readFile(path, "utf8"));

	const runIdOf = (stdout: string): string | null => {
		try {
			const parsed: unknown = JSON.parse(stdout);
			const id = typeof parsed === "object" && parsed !== null ? (parsed as { id?: unknown }).id : undefined;
			return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id) ? id : null;
		} catch {
			return null;
		}
	};

	const recordText = async (runId: string): Promise<string | null> => {
		for (const dir of options.execDirs) {
			try {
				const parsed: unknown = JSON.parse(await readText(join(dir, runId, "record.json")));
				const text = typeof parsed === "object" && parsed !== null ? (parsed as { text?: unknown }).text : undefined;
				return typeof text === "string" ? text : "";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
				throw error;
			}
		}
		return null;
	};

	return {
		async launch(executionId) {
			const started = await options.raf.run(["exec", "start", "bash", "--cwd", options.cwd], runnerScript(options, executionId));
			const id = started.code === 0 ? runIdOf(started.stdout) : null;
			if (id === null) throw new Error(`raf exec start failed (exit ${started.code}): ${errorTail(started.stderr)}`);
			return id;
		},
		async probe(executionId) {
			const listed = await options.raf.run(["exec", "list"]);
			if (listed.code !== 0) throw new Error(`raf exec list failed (exit ${listed.code}): ${errorTail(listed.stderr)}`);
			let runs: unknown;
			try {
				runs = (JSON.parse(listed.stdout) as { runs?: unknown }).runs;
			} catch (error) {
				throw new Error(`raf exec list did not answer with JSON: ${errorText(error)}`);
			}
			if (!Array.isArray(runs)) throw new Error("raf exec list gave no runs list");
			const needle = needleOf(executionId);
			const found: { launchId: string; alive: boolean }[] = [];
			for (const run of runs as { id?: unknown; shell?: unknown; state?: unknown }[]) {
				if (typeof run.id !== "string" || run.shell !== "bash") continue;
				const text = await recordText(run.id);
				if (text !== null && text.includes(needle)) found.push({ launchId: run.id, alive: run.state === "running" });
			}
			// Two records for one execution would be two starts; the alive one is the one that matters, and the folder decides the rest.
			return found.find((run) => run.alive) ?? found[0] ?? null;
		},
		async stop(launchId) {
			const stopped = await options.raf.run(["exec", "stop", launchId]);
			if (stopped.code !== 0) throw new Error(`raf exec stop failed (exit ${stopped.code}): ${errorTail(stopped.stderr)}`);
		},
	};
}
