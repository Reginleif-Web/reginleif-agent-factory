// ComfyUI on demand (owner decision): when a job comes and ComfyUI is not reachable, the worker starts it (hidden window, through the
// repo's one start helper), waits for it with a bound, and after an idle period stops it again. Only a process this worker started
// is ever stopped, and it is found by its identity (pid plus creation time, runner/identity.ts), recorded in a file at the start so a
// worker that restarts still knows its own. A ComfyUI the owner started has no record here, so it is never touched, and a record
// whose pid now belongs to another process (a reused pid) stops nothing.
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../../deploy/owned-write.ts";
import { spawnHidden } from "../../process-hygiene/hidden-process.ts";
import { identityOf, identityReading, killReading, type ProcessControl, type ProcessIdentity, type ProcessTable } from "../../runner/identity.ts";
import { MachineStateError } from "../../contracts/machine-activities.ts";
import type { Clock } from "../api.ts";
import type { ComfyuiSettings } from "./settings.ts";

export interface LaunchSpec {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	/** Where the program's output goes (ComfyUI is chatty and has no other log). */
	readonly logPath: string;
}

export interface StartedProcess {
	readonly pid: number;
	/** Ends the process this call just made, for a start that cannot be tracked. Not used after the identity is recorded. */
	readonly kill: () => void;
}

/** Starts a program with no window and no shell, and lets it outlive the worker. */
export type Spawner = (spec: LaunchSpec) => Promise<StartedProcess>;

/** The real spawner: the repo's hidden-process helper, output to a file, detached so a worker restart leaves ComfyUI up (its record says whose it is). */
export const spawnComfy: Spawner = async (spec) => {
	await mkdir(dirname(spec.logPath), { recursive: true });
	const log = openSync(spec.logPath, "a");
	try {
		const child = spawnHidden(spec.command, [...spec.args], { cwd: spec.cwd, detached: true, stdio: ["ignore", log, log], windowsHide: true, shell: false });
		const failed = new Promise<never>((_resolve, reject) => child.once("error", reject));
		child.unref();
		// A program that cannot start reports it on the next tick; one that starts has a pid by now.
		await Promise.race([failed, new Promise<void>((resolve) => setImmediate(resolve))]);
		if (child.pid === undefined) throw new Error(`${spec.command} did not start`);
		return { pid: child.pid, kill: () => void child.kill() };
	} finally {
		closeSync(log);
	}
};

const RecordSchema = z.object({ owned: z.object({ pid: z.number().int().positive(), createdAt: z.string().min(1), startedAt: z.string() }).nullable() });

export interface ComfyProcessPorts {
	readonly settings: Pick<ComfyuiSettings, "launch" | "startTimeoutSeconds" | "idleSeconds" | "pollMs">;
	readonly spawn: Spawner;
	readonly table: ProcessTable;
	readonly control: ProcessControl;
	readonly clock: Clock;
	/** The record of the process this worker started: one file, written whole. */
	readonly recordPath: string;
	readonly logPath: string;
	/** Does ComfyUI answer? */
	readonly reachable: () => Promise<boolean>;
	/** Jobs ComfyUI holds now (running and queued), whoever sent them; null when it does not answer. */
	readonly queued: () => Promise<number | null>;
}

export type StopOutcome =
	| "stopped"
	/** A job of the factory is running or ComfyUI holds a job of anyone. */
	| "busy"
	| "not-idle"
	/** The worker did not start this ComfyUI (or has no record of one): it is never stopped. */
	| "not-ours"
	/** The recorded process is gone or its pid is another process now: the record is dropped, nothing is killed. */
	| "gone"
	/** The process table could not be read: nothing is concluded and nothing is killed. */
	| "unreadable";

export interface ComfyProcess {
	/** Makes sure ComfyUI answers: starts it when it does not (if the machine is set up to), and waits for it. `beat` is called while it waits. */
	ensureRunning(beat?: () => void): Promise<"already-running" | "started">;
	/** A job of the factory begins / ends: the idle period is counted from the end. */
	jobStarted(): void;
	jobEnded(): void;
	stopIfIdle(): Promise<StopOutcome>;
}

export function createComfyProcess(ports: ComfyProcessPorts): ComfyProcess {
	const { settings, clock } = ports;
	let inFlight = 0;
	let lastActivityMs = clock.now().getTime();
	// One start at a time: two jobs that find ComfyUI down must not start two.
	let starting: Promise<"already-running" | "started"> | null = null;

	const readOwned = async (): Promise<ProcessIdentity | null> => {
		let text: string;
		try {
			text = await readFile(ports.recordPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		const record = RecordSchema.safeParse(JSON.parse(text));
		if (!record.success) throw new Error(`the record of the ComfyUI this worker started (${ports.recordPath}) cannot be read`);
		return record.data.owned === null ? null : { pid: record.data.owned.pid, createdAt: record.data.owned.createdAt };
	};
	// A record is never deleted (the repo removes files only where it made them, deploy/owned.ts); "none" is written over it.
	const writeOwned = async (owned: ProcessIdentity | null): Promise<void> => {
		await mkdir(dirname(ports.recordPath), { recursive: true });
		await writeFileAtomic(ports.recordPath, JSON.stringify({ owned: owned === null ? null : { ...owned, startedAt: clock.now().toISOString() } }));
	};

	const waitUntilUp = async (identity: ProcessIdentity, beat: () => void): Promise<void> => {
		const deadline = clock.now().getTime() + settings.startTimeoutSeconds * 1000;
		for (;;) {
			if (await ports.reachable()) return;
			const reading = await identityReading(ports.table, identity);
			if (reading.state === "gone" || reading.state === "recycled") {
				await writeOwned(null);
				throw new MachineStateError(`ComfyUI ended while it was starting; its output is in ${ports.logPath}`);
			}
			if (clock.now().getTime() >= deadline) {
				// It is ours (just recorded), so it is ended by its identity; whether the end worked is not asked: the next start looks again.
				await killReading(ports.table, ports.control, identity).catch(() => undefined);
				await writeOwned(null);
				throw new MachineStateError(`ComfyUI did not answer within ${settings.startTimeoutSeconds} s of its start and was stopped; its output is in ${ports.logPath}`);
			}
			beat();
			await clock.sleep(settings.pollMs);
		}
	};

	const start = async (beat: () => void): Promise<"already-running" | "started"> => {
		if (await ports.reachable()) return "already-running";
		const launch = settings.launch;
		if (launch === null) throw new MachineStateError("ComfyUI is not running and this machine is not set up to start it (no `launch` in generators.comfyui)");
		// A start that an earlier worker began and that is still coming up: wait for it, never start a second one.
		const earlier = await readOwned();
		if (earlier !== null && (await identityReading(ports.table, earlier)).state === "alive") {
			await waitUntilUp(earlier, beat);
			return "started";
		}
		const started = await ports.spawn({ command: launch.command, args: launch.args, cwd: launch.cwd, logPath: ports.logPath });
		const identity = await identityOf(ports.table, started.pid);
		if (identity === null) {
			// A process we cannot identify could never be stopped safely later, so it is not left running.
			started.kill();
			throw new MachineStateError("ComfyUI was started but its process identity could not be read, so it was ended again");
		}
		await writeOwned(identity);
		await waitUntilUp(identity, beat);
		return "started";
	};

	return {
		ensureRunning(beat = () => undefined) {
			starting ??= start(beat).finally(() => {
				starting = null;
			});
			return starting;
		},
		jobStarted() {
			inFlight += 1;
			lastActivityMs = clock.now().getTime();
		},
		jobEnded() {
			inFlight = Math.max(0, inFlight - 1);
			lastActivityMs = clock.now().getTime();
		},
		async stopIfIdle() {
			if (inFlight > 0) return "busy";
			const owned = await readOwned();
			if (owned === null) return "not-ours";
			if (clock.now().getTime() - lastActivityMs < settings.idleSeconds * 1000) return "not-idle";
			// Whoever else sent ComfyUI a job (the owner at its page) is a reason to stay up, and counts as activity.
			const queued = await ports.queued();
			if (queued !== null && queued > 0) {
				lastActivityMs = clock.now().getTime();
				return "busy";
			}
			const reading = await killReading(ports.table, ports.control, owned);
			if (reading.outcome === "unreadable") return "unreadable";
			await writeOwned(null);
			return reading.outcome === "killed" ? "stopped" : "gone";
		},
	};
}
