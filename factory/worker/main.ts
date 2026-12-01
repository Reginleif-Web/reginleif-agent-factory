// Entry point of the executor: `node <release>/factory/worker/main.ts --release-dir <release> --factory-root <root>`, the
// command line `raf factory start` uses (modules.md, "Executor start contract"; src/factory-executor.ts). The process stays in
// the foreground, writes its own log to `<root>/executor.log` and ends with a nonzero code when its start fails (Rig reads the
// first seconds of stderr). It never takes `rig.lock` and never writes `state.json`.
// Exit codes: 0 stopped by `executor.stop` or a signal; 2 bad arguments; 3 the start checks failed (release, settings,
// credential store); 1 anything else.
import { appendFile, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { windowsCredentials, powershellRunner } from "./credentials.ts";
import { runExecutor, type LogFields } from "./executor.ts";
import { verifyRelease } from "./release-check.ts";
import { layoutOf, parseWorkerSettings } from "./settings.ts";

const pendingLogs = new Set<Promise<unknown>>();

export interface MainArgs {
	readonly releaseDir: string;
	readonly factoryRoot: string;
}

/** Exactly the two options Rig passes; anything else is refused. */
export function parseArgs(argv: readonly string[]): MainArgs | null {
	let releaseDir: string | null = null;
	let factoryRoot: string | null = null;
	for (let i = 0; i < argv.length; i += 2) {
		const value = argv[i + 1];
		if (value === undefined || value === "") return null;
		if (argv[i] === "--release-dir") releaseDir = value;
		else if (argv[i] === "--factory-root") factoryRoot = value;
		else return null;
	}
	return releaseDir === null || factoryRoot === null ? null : { releaseDir, factoryRoot };
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseArgs(argv);
	if (args === null) {
		process.stderr.write("usage: main.ts --release-dir <release> --factory-root <root>\n");
		return 2;
	}
	const layout = layoutOf(args.factoryRoot);
	const logPath = join(args.factoryRoot, "executor.log");
	const log = (event: string, fields: LogFields = {}): void => {
		const write = appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`).catch(() => undefined);
		pendingLogs.add(write);
		void write.then(() => pendingLogs.delete(write));
	};

	let started;
	try {
		const problems = await verifyRelease(args.releaseDir);
		if (problems.length > 0) {
			process.stderr.write(`the release does not match its manifest: ${problems.slice(0, 20).join(", ")}\n`);
			return 3;
		}
		const settings = parseWorkerSettings(JSON.parse(await readFile(layout.settings, "utf8")));
		if (process.platform !== "win32") throw new Error("the credential store of this executor is the Windows credential store");
		const scriptPath = settings.credentials.scriptPath ?? join(args.releaseDir, "factory", "worker", "credential-store.ps1");
		const credentials = windowsCredentials({ prefix: settings.credentials.prefix, run: powershellRunner(scriptPath) });
		started = { settings, credentials, version: basename(args.releaseDir) };
	} catch (error) {
		process.stderr.write(`the executor cannot start: ${errorText(error)}\n`);
		return 3;
	}

	// A termination signal ends the executor like the stop file does.
	const abort = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.once(signal, () => abort.abort());
	try {
		await runExecutor({ settings: started.settings, factoryRoot: args.factoryRoot, releaseDir: args.releaseDir, version: started.version }, { credentials: started.credentials, log, abort: abort.signal });
		return 0;
	} catch (error) {
		log("failed", { error: errorText(error) });
		process.stderr.write(`the executor failed: ${errorText(error)}\n`);
		return 1;
	}
}

if (import.meta.main) {
	// The native runtime of the Temporal SDK can keep the event loop alive after the workers stopped: the stop is an exit.
	const code = await main(process.argv.slice(2));
	await Promise.allSettled([...pendingLogs]);
	process.exit(code);
}
