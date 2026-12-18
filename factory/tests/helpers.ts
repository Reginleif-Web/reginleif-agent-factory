// Test helpers: every test stack has its own project name (af-test-<random>), its own secrets directory under the
// language temp directory and its own free port, and is removed by dispose() (call it from an after hook, which runs
// also when tests fail).
//
// Cleanup is registered BEFORE the resource it undoes is created (Cleanups.add, then create), so a failure at any step,
// even halfway through creating a resource, still removes everything that may exist. Removal is idempotent: removing a
// project that was never created is a no-op, so registering early is safe.
//
// More guards close the paths on which a plain after hook is not enough:
//  - Every Cleanups that has work is also disposed by a root-level after hook of the test file (disposeAllLive), so a
//    stack whose creator was still running when its own after hook ran (a timed-out before hook, which does not stop its
//    body) is removed once the creator has finished: runAll waits for the creators registered with track().
//  - A process that is told to end (SIGINT, SIGTERM, SIGBREAK, process.exit, an uncaught error) while a stack of its own
//    still exists starts a detached reaper (tests/reap-after-exit.ts) that waits for it to be gone and then sweeps; the
//    sweep removes the stack by its dead owner label. Nothing can run in a process that is killed outright (SIGKILL,
//    TaskStop), so this is not enough alone:
//  - Every run, in any worktree, starts by sweeping the stacks of dead owners (reapDeadOwnersOnce here and in
//    global-setup.ts, tests/dead-owners.ts), so a stack that outlived its process is removed at the next start anywhere,
//    not only at the next start in the same worktree.
import { randomBytes } from "node:crypto";
import { spawnSurvivor } from "../process-hygiene/hidden-process.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import type { OwnedDir } from "../deploy/owned.ts";
import { createSecrets } from "../deploy/setup-secrets.ts";
import { currentOwner, reapDeadOwnersOnce } from "./dead-owners.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { TEST_COMPOSE_FILES } from "./compose-files.ts";
import { claimPort, upOnFreePort } from "../deploy/port-retry.ts";
import { findContainer, newRunId, ownedResources, removeOwned, run, runChecked, stackArgs, stackEnv, startStack, waitHealthy, waitPortAccepts, type RunResult } from "../deploy/lib.ts";

// Every stack this process creates is labelled with this owner (compose.run.yml, read from the environment by compose).
process.env.AF_OWNER = currentOwner();

// A stack of undo actions, run last-registered first; one failing action does not stop the rest.
export class Cleanups {
	private static readonly live = new Set<Cleanups>();
	private readonly actions: Array<() => Promise<unknown>> = [];
	private readonly inFlight = new Set<Promise<unknown>>();

	add(action: () => Promise<unknown>): void {
		this.actions.push(action);
		Cleanups.live.add(this);
	}

	/** Registers work that creates what the cleanups undo; runAll waits for it, so nothing appears after the removal. */
	track<T>(work: Promise<T>): Promise<T> {
		Cleanups.live.add(this);
		const settled = work.then(
			() => undefined,
			() => undefined,
		);
		this.inFlight.add(settled);
		void settled.then(() => this.inFlight.delete(settled));
		return work;
	}

	async runAll(): Promise<void> {
		await Promise.all([...this.inFlight]);
		const errors: unknown[] = [];
		for (const action of this.actions.splice(0).reverse()) {
			try {
				await action();
			} catch (error) {
				errors.push(error);
			}
		}
		Cleanups.live.delete(this);
		if (errors.length > 0) throw new AggregateError(errors, "cleanup failed");
	}

	/** Whether this process still has a stack (or anything else) registered that no cleanup has removed. */
	static hasLive(): boolean {
		return Cleanups.live.size > 0;
	}

	/** Runs every Cleanups of this process that still has work (all of them are tried; failures are reported together). */
	static async disposeAllLive(): Promise<void> {
		const errors: unknown[] = [];
		for (const cleanups of [...Cleanups.live]) {
			try {
				await cleanups.runAll();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, "cleanup of leftover stacks failed");
	}
}

// Under the test runner only (not in a script that merely imports the helpers): the last word of every test file.
if (process.env.NODE_TEST_CONTEXT) after(() => Cleanups.disposeAllLive());

const REAPER = fileURLToPath(new URL("./reap-after-exit.ts", import.meta.url));

/**
 * A process that ends with stacks of its own still registered starts the reaper (reap-after-exit.ts): detached, so it
 * outlives this process, waits for this pid to be gone, then sweeps. Starting a process is all that is possible in an `exit`
 * handler (no await), and it is also how the signal handlers below end the process.
 */
let reaperStarted = false;
const leaveReaperBehind = (): void => {
	if (reaperStarted || !Cleanups.hasLive()) return;
	reaperStarted = true;
	const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
	// Not recorded in the run's ledger: the exit sweep of this process runs right after this handler and would close a recorded reaper.
	spawnSurvivor(process.execPath, [REAPER, String(process.pid)], { detached: true, stdio: "ignore", windowsHide: true, env }).unref();
};
process.once("exit", leaveReaperBehind);
// A handler replaces the default end of the process on these signals, so each one ends it itself (the conventional 128 + n).
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGBREAK", 149]] as const) {
	process.once(signal, () => {
		leaveReaperBehind();
		process.exit(code);
	});
}

export interface TestStack {
	readonly project: string;
	readonly runId: string;
	readonly secretsDir: string;
	port: number; // changes only while the stack is being started (upOnFreePort)
	readonly composeFiles: readonly string[];
	container: string;
	dispose(): Promise<void>;
	secret(name: string): Promise<string>;
}

export const newProject = (): string => `af-test-${randomBytes(4).toString("hex")}`;

// A secrets directory that cleanups removes (registered first, then created).
export const newSecretsDir = async (cleanups: Cleanups): Promise<string> => {
	let dir: OwnedDir | undefined;
	cleanups.add(() => disposeScratch(dir));
	dir = await makeScratch("af-test-secrets-");
	createSecrets(dir.path);
	return dir.path;
};

// Registers the removal of everything that carries a new run id, then returns the project and the id; nothing exists yet,
// and removing nothing is fine. The removal fails (with docker's output) when a docker command fails or anything is left.
export const trackedProject = (cleanups: Cleanups): { project: string; runId: string } => {
	const project = newProject();
	const runId = newRunId();
	cleanups.add(() => removeOwned(runId));
	return { project, runId };
};

// Everything this run created that still exists, by its label. Throws when a listing fails (never reads as "empty").
export const leftovers = async (runId: string): Promise<string[]> => {
	const found = await ownedResources(runId);
	return [...found.containers.map((n) => `container ${n}`), ...found.volumes.map((n) => `volume ${n}`), ...found.networks.map((n) => `network ${n}`)];
};

// Creates the stack and waits until it is healthy. If anything fails on the way, what was created is removed.
export const createTestStack = async (): Promise<TestStack> => {
	const cleanups = new Cleanups();
	const build = async (): Promise<TestStack> => {
		// Inside the tracked creation: a disposal that starts while the sweep runs waits for this stack and removes it.
		await reapDeadOwnersOnce();
		const secretsDir = await newSecretsDir(cleanups);
		const port = await claimPort();
		const { project, runId } = trackedProject(cleanups);
		const stack: TestStack = {
			runId,
			project,
			secretsDir,
			port,
			composeFiles: TEST_COMPOSE_FILES,
			container: "",
			dispose: () => cleanups.runAll(),
			secret: (name) => readFile(join(secretsDir, name), "utf8"),
		};
		stack.container = await upOnFreePort(stack, () => startStack({ project, secretsDir, port: stack.port, runId, composeFiles: TEST_COMPOSE_FILES }));
		return stack;
	};
	try {
		return await cleanups.track(build());
	} catch (error) {
		// A failed removal is reported together with the failure that caused it, never swallowed (a swallowed one is a leak).
		try {
			await cleanups.runAll();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "creating the test stack failed, and so did removing what it had created");
		}
		throw error;
	}
};

// The stack that global-setup.ts started for the whole run, as it is passed to the test files.
export const SHARED_STACK_ENV = "AF_SHARED_STACK";
export interface SharedStackInfo {
	readonly project: string;
	readonly runId: string;
	readonly secretsDir: string;
	port: number; // changes only while the stack is being started (upOnFreePort)
	readonly composeFiles: readonly string[];
}

// The run-wide stack, for files that only read it or write data into their own tables (never restart, kill, recreate or
// reconfigure it, and never run DDL a concurrent pg_dump could trip over). Waits until it is healthy; dispose() does
// nothing, global-setup.ts's teardown removes it. Without global setup (a single file run by hand) it falls back to an
// own stack that dispose() removes, so every file still runs alone.
export const sharedStack = async (): Promise<TestStack> => {
	const text = process.env[SHARED_STACK_ENV];
	if (!text) return createTestStack();
	const info = JSON.parse(text) as SharedStackInfo;
	const container = await findContainer(info.project);
	await waitHealthy(container);
	await waitPortAccepts(info.port);
	return {
		...info,
		container,
		dispose: async () => {},
		secret: (name) => readFile(join(info.secretsDir, name), "utf8"),
	};
};

// The database bench stack: a second stack of the run, started by global-setup.ts only next to the shared one. It differs
// from it by a third compose file that mounts a test pg_hba.conf allowing the application roles to log in to the per-file
// databases af_test_* (the production pg_hba.conf allows the network only to agent_factory and stays as it is).
export const BENCH_STACK_ENV = "AF_BENCH_STACK";
const benchFile = (name: string): string => fileURLToPath(new URL(`./bench/${name}`, import.meta.url));

/** The test override of the bench stack; callers pass it to stackArgs as `"-f", BENCH_COMPOSE_FILE`. */
export const BENCH_COMPOSE_FILE = benchFile("compose.bench.yml");
export const benchStackEnv = (options: SharedStackInfo): Record<string, string> => ({ ...stackEnv(options), AF_BENCH_HBA: benchFile("pg_hba.bench.conf") });

/** Registers the cleanups of a bench stack and returns its info (nothing exists yet); the caller runs startBenchStack. */
export const newBenchStackInfo = async (cleanups: Cleanups): Promise<SharedStackInfo> => {
	const secretsDir = await newSecretsDir(cleanups);
	const port = await claimPort();
	const { project, runId } = trackedProject(cleanups);
	return { project, runId, secretsDir, port, composeFiles: TEST_COMPOSE_FILES };
};

/** Starts the bench stack and waits until it is healthy. */
export const startBenchStack = async (info: SharedStackInfo): Promise<string> => {
	await upOnFreePort(info, () => runChecked("docker", stackArgs(info, "-f", BENCH_COMPOSE_FILE, "up", "-d", "postgres"), { env: benchStackEnv(info) }));
	const container = await findContainer(info.project);
	await waitHealthy(container);
	await waitPortAccepts(info.port);
	return container;
};

// The run-wide bench stack of global setup (healthy on return). Without global setup (a file run by hand) it starts an
// own one that dispose() removes.
export const benchStack = async (): Promise<TestStack> => {
	const text = process.env[BENCH_STACK_ENV];
	if (text) {
		const info = JSON.parse(text) as SharedStackInfo;
		const container = await findContainer(info.project);
		await waitHealthy(container);
		await waitPortAccepts(info.port);
		return { ...info, container, dispose: async () => {}, secret: (name) => readFile(join(info.secretsDir, name), "utf8") };
	}
	const cleanups = new Cleanups();
	try {
		return await cleanups.track((async () => {
			await reapDeadOwnersOnce(); // inside the tracked creation, see createTestStack
			const info = await newBenchStackInfo(cleanups);
			const container = await startBenchStack(info);
			return { ...info, container, dispose: () => cleanups.runAll(), secret: (name: string) => readFile(join(info.secretsDir, name), "utf8") };
		})());
	} catch (error) {
		try {
			await cleanups.runAll();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "creating the bench stack failed, and so did removing what it had created");
		}
		throw error;
	}
};

export const compose = (stack: TestStack, ...args: string[]): Promise<RunResult> =>
	run("docker", stackArgs(stack, ...args), { env: stackEnv(stack) });
