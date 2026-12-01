// Recovery: restores a backup into a NEW compose project (a new volume) beside the old one, proves the result with the
// same comparisons as the restore check, and only then reports it ready to be switched to.
//
//   node deploy/backup/restore.ts --manifest <af-<stamp>-<hex>.manifest.json> --secrets <secrets dir> [--port <free port>]
//                                 [--live-project <compose project>] [--erasure-file <file>]
//
// The newest erasure list (history.md "Restore"): the restore applies the list of the dump, the erasure file the API writes beside
// the backups (af-erasures.json in the manifest's directory, or the file --erasure-file names; one that exists and cannot be read, or a
// named one that is missing, stops the restore), the lists in the manifests of the
// backups beside the one restored, and the list of the live stack (`agent-factory`, or the project named by --live-project, which
// must then be readable), so text the owner erased after the backup is blanked again; it cannot finish without that
// (restore-check.ts, completeRestore), and a list that cannot be read or applied removes the new project.
//
// Ownership: this command never learns that a resource is "its own" by looking at it. It always creates a project with
// a name no one gave it (agent-factory-restored-<run id>), refuses when any container, volume or network of that name
// exists (a failed listing is an error, never "nothing there"), labels everything it creates with the run id, and on
// failure removes only what carries that label. It does not name an existing project, and it never drops or empties a
// database: the new server's init makes an empty application database and the dump is restored into that one. The same
// holds for the Temporal databases of a backup that has them (init makes them empty, the dumps go into them, restored as
// af_temporal, the owner they have in the live system). The proof is the restore check's comparison (row counts, foreign
// keys, image, owner of the Temporal objects); the migrations to head are not run here: they are the next step of the
// switch-over, run by the stack's own migration command (docs/agent-factory/recovery.md).
//
// The old stack and its volume are never touched, and no command removes the old volume. After success a person
// switches over (docs/agent-factory/recovery.md): stop the old stack, start the new project on the real port.
//
// Passwords: the secrets directory holds them as files; they reach the server only through its secret mounts and
// passfiles in the container (lib.ts), never an environment variable or a command line.
import { resolve } from "node:path";
import { integerValue, parseCliArgs, reportCliFailure } from "../cli-args.ts";
import { secretsReadiness } from "../setup-secrets.ts";
import { collectErasures, completeRestore, verifyBackupFiles } from "./restore-check.ts";
import { claimPort, upOnFreePort, type PortHolder } from "../port-retry.ts";
import { newRunId, projectResourcesExist, removeOwned, startStack, type StackOptions } from "../lib.ts";

export interface RestoreOptions {
	readonly manifestPath: string;
	readonly secretsDir: string;
	// Loopback port of the new server; a free one when omitted.
	readonly port?: number;
	// The compose project of the live stack this restore replaces: its erasure list is read too (an erasure made after the newest
	// backup exists only there). Absent: no live stack is asked (the lists of the backups in the manifest's directory still apply).
	readonly liveProject?: string;
	// With liveProject: true stops the restore when that stack cannot be read; false only notes it in the result.
	readonly requireLive?: boolean;
	// The erasure file to read instead of the one beside the manifests (history/erasure-file.ts); it must exist and be readable.
	// Absent: the file in the manifest's directory is read when it exists, and must then be readable.
	readonly erasureFile?: string;
	// Tests only: the run id the project name is built from (lets a test occupy that name first).
	readonly runId?: string;
	// Tests only: extra compose files of the new stack (StackOptions.composeFiles); production never passes one.
	readonly composeFiles?: readonly string[];
}

export interface RestoreResult {
	readonly ok: boolean;
	readonly problems: string[];
	readonly project: string;
	readonly port: number;
	readonly runId: string;
	// What a person should know although the restore succeeded (a source of the erasure list that was not available).
	readonly notes: readonly string[];
}

export const restoredProjectName = (runId: string): string => `agent-factory-restored-${runId}`;

export const restore = async (options: RestoreOptions): Promise<RestoreResult> => {
	const runId = options.runId ?? newRunId();
	const project = restoredProjectName(runId);
	// A port the caller named is used as it is; one chosen here is picked again by upOnFreePort when it is taken before docker binds it.
	const holder: PortHolder = { port: options.port ?? (await claimPort()), runId };
	const fail = (problems: string[]): RestoreResult => ({ ok: false, problems, project, port: holder.port, runId, notes: [] });
	// The secrets must be ready (all seven files, valid, protected, outside a git checkout unless git ignores the place)
	// before anything else happens and long before any resource exists: a stack started with a missing or exposed secret
	// would fail late and leave a half-made project to clean up.
	try {
		const unready = secretsReadiness(options.secretsDir);
		if (unready.length > 0) return fail(unready.map((problem) => `secrets are not ready: ${problem}`));
	} catch (error) {
		return fail([`could not check the secrets: ${error instanceof Error ? error.message : String(error)}`]);
	}
	let verified;
	try {
		verified = await verifyBackupFiles(options.manifestPath);
	} catch (error) {
		return fail([error instanceof Error ? error.message : String(error)]);
	}

	// Refuse before creating anything when the name is taken in any way. Nothing carries this run's label yet, so there
	// is nothing to clean up on this path.
	try {
		const taken = await projectResourcesExist(project);
		if (taken.length > 0) return fail([`refused: ${project} already exists (${taken.join(", ")}); nothing was changed`]);
	} catch (error) {
		return fail([`could not check whether ${project} exists: ${error instanceof Error ? error.message : String(error)}`]);
	}

	// The newest erasure list (history.md "Restore"): read before anything is created, so a list that cannot be read stops the
	// restore with nothing to clean up. completeRestore applies it and cannot succeed without it.
	let erasures;
	try {
		erasures = await collectErasures(options.manifestPath, options.liveProject === undefined ? undefined : { project: options.liveProject, required: options.requireLive ?? false }, options.erasureFile);
	} catch (error) {
		return fail([`could not collect the erasure list: ${error instanceof Error ? error.message : String(error)}`]);
	}
	if (erasures.problems.length > 0) return fail([...erasures.problems]);

	const stackOf = (): StackOptions => ({ project, secretsDir: resolve(options.secretsDir), port: holder.port, runId, composeFiles: options.composeFiles });
	let keep = false;
	try {
		const container = options.port === undefined ? await upOnFreePort(holder, () => startStack(stackOf())) : await startStack(stackOf());
		const { problems } = await completeRestore(container, verified, erasures);
		if (problems.length > 0) throw new Error(problems.join("; "));
		keep = true;
		return { ok: true, problems: [], project, port: holder.port, runId, notes: [...erasures.notes] };
	} catch (error) {
		return fail([error instanceof Error ? error.message : String(error)]);
	} finally {
		if (!keep) {
			try {
				await removeOwned(runId);
			} catch (cleanup) {
				console.error(`cleanup of run ${runId} failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`);
				process.exitCode = 1;
			}
		}
	}
};

if (import.meta.main) {
	const usage = "usage: node deploy/backup/restore.ts --manifest <manifest file> --secrets <secrets dir> [--port <port>] [--live-project <compose project>] [--erasure-file <file>]";
	try {
		const { values } = parseCliArgs(process.argv.slice(2), {
			flags: { "--manifest": "value", "--secrets": "value", "--port": "value", "--live-project": "value", "--erasure-file": "value" },
			required: ["--manifest", "--secrets"],
		});
		const port = values["--port"] === undefined ? undefined : integerValue("--port", values["--port"], 1, 65535);
		// The live stack is asked for its erasure list by default (the project `agent-factory`); a project named here must be readable.
		const liveProject = values["--live-project"] ?? "agent-factory";
		const result = await restore({ manifestPath: values["--manifest"] as string, secretsDir: values["--secrets"] as string, port, liveProject, requireLive: values["--live-project"] !== undefined, erasureFile: values["--erasure-file"] });
		if (result.ok) {
			console.log(`restored and verified in project ${result.project} (loopback port ${result.port}); the old stack was not touched`);
			for (const note of result.notes) console.log(`note: ${note}`);
		} else {
			console.error("restore FAILED, the old stack was not touched:");
			for (const problem of result.problems) console.error(`  - ${problem}`);
			process.exitCode = 1;
		}
	} catch (error) {
		reportCliFailure(error, "restore FAILED", usage);
	}
}
