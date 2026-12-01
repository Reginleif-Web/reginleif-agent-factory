// Restore check: proves that a backup can be restored and that the restored database equals what was backed up.
//
//   node deploy/backup/restore-check.ts --manifest <path to af-<stamp>.manifest.json> [--prefix af-restore-check]
//
// Steps: verify the backup files (every completion artifact is required and checked by content); start a scratch server
// (same image, same compose file, own project name, own throw-away secrets, a free loopback port); restore the dump into
// an empty database there (the Temporal dumps as af_temporal, the owner they have in the live system); compare the row
// counts, the foreign keys (a key the backup recorded as NOT VALID may restore NOT VALID), the server's image and major
// version and, for Temporal, the owner of every restored object with the manifest; run the migrations to head over the
// restored database; remove the scratch server whatever happened. The scratch server is the one place the superuser is
// used (over its local socket, for the application dump and the comparison): it holds no data of the real stack. Exits 1
// on any difference or error, listing every problem found.
//
// The pieces that restore.ts (the real recovery command) shares with the check live here, so both do the same thing:
// verifyBackupFiles, restoreDump, applyDatabaseGrants and compareCatalog.
import { spawnHidden as spawn } from "../../process-hygiene/hidden-process.ts";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseCliArgs, reportCliFailure } from "../cli-args.ts";
import { createSecrets } from "../setup-secrets.ts";
import { applyTemporalSql } from "../bootstrap-temporal.ts";
import { TEMPORAL_DATABASES, TEMPORAL_ROLE } from "../init-postconditions.ts";
import { migrate } from "../../db/migrate.ts";
import { MANIFEST_FORMAT, streamDump, type DumpFile, type Manifest } from "./backup.ts";
import { DATABASE, FOREIGN_KEYS_SQL, ROW_COUNTS_SQL, execArgs, findContainer, newRunId, psql, removeOwned, runChecked, startStack, type ForeignKey } from "../lib.ts";
import { OwnedDir } from "../owned.ts";
import { claimPort, upOnFreePort, type PortHolder } from "../port-retry.ts";
import { erasureFileIn, readErasureFile } from "../../history/erasure-file.ts";
import { ERASE_LIST_JSON_SQL, ERASE_LIST_PRESENT_SQL, HISTORY_PRESENT_SQL, blankErasuresSql, mergeErasures, parseListedErasures, unblankedErasuresSql, type ListedErasure } from "../../history/erase-list.ts";

// The names a finished backup has (backup.ts): <stamp>-<8 hex>. Only the final manifest counts; a `.partial` is not one.
export const MANIFEST_NAME = /^af-\d{8}T\d{6}Z-[0-9a-f]{8}\.manifest\.json$/;
export const DUMP_NAME = /^af-\d{8}T\d{6}Z-[0-9a-f]{8}\.dump$/;
// The dump of one Temporal database of that backup: af-<stamp>-<8 hex>.<database>.dump (backup.ts, temporalDumpFile).
const temporalDumpName = (database: string): RegExp => new RegExp(`^af-\\d{8}T\\d{6}Z-[0-9a-f]{8}\\.${database}\\.dump$`);

export interface RestoreCheckOptions {
	readonly manifestPath: string;
	// Project names of the scratch stack start with this prefix (tests pass an `af-test-` one).
	readonly prefix?: string;
	// A scratch server shared by several checks (one start instead of one per check); the caller closes it.
	readonly scratch?: ScratchServer;
	readonly hooks?: RestoreDumpHooks;
	// Tests only: extra compose files of the scratch stack this check starts itself (StackOptions.composeFiles).
	readonly composeFiles?: readonly string[];
}

export interface RestoreCheckResult {
	readonly ok: boolean;
	readonly problems: string[];
	// The migrations the check applied to the restored database ("migrations to head"): empty when the restored database was
	// already at head. Absent when the check stopped before that step.
	readonly migrated?: string[];
}

const sha256OfFile = async (file: string): Promise<string> => {
	const hash = createHash("sha256");
	await pipeline(createReadStream(file), async (source) => {
		for await (const chunk of source) hash.update(chunk as Buffer);
	});
	return hash.digest("hex");
};

const readManifest = async (path: string): Promise<Manifest> => {
	const name = basename(path);
	if (name.endsWith(".partial")) throw new Error(`manifest is a .partial file, not a completed backup: ${path}`);
	if (!MANIFEST_NAME.test(name)) throw new Error(`manifest is invalid (${path}): its name is not af-<stamp>-<8 hex>.manifest.json`);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		throw new Error(`manifest missing or unreadable: ${path}`);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`manifest is not valid JSON: ${path}`);
	}
	const bad = manifestProblems(value);
	if (bad.length > 0) throw new Error(`manifest is invalid (${path}): ${bad.join("; ")}`);
	return value as Manifest;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Every field of the manifest, by content. The problems are listed; an empty list means the manifest is well formed.
export const manifestProblems = (value: unknown): string[] => {
	if (!isObject(value)) return ["not a JSON object"];
	const problems: string[] = [];
	if (value.format !== MANIFEST_FORMAT) problems.push(`format is not ${MANIFEST_FORMAT}`);
	for (const key of ["createdAt", "serverVersion", "image"]) {
		if (typeof value[key] !== "string" || value[key] === "") problems.push(`${key} is not a non-empty string`);
	}
	if (typeof value.createdAt === "string" && Number.isNaN(Date.parse(value.createdAt))) problems.push("createdAt is not a date");
	if (typeof value.serverVersionNum !== "number" || !Number.isFinite(value.serverVersionNum)) problems.push("serverVersionNum is not a number");
	if (value.database !== DATABASE) problems.push(`database is not ${DATABASE}`);
	problems.push(...dumpProblems("dump", value.dump, DUMP_NAME, "af-<stamp>-<8 hex>.dump"));
	problems.push(...countsProblems("rowCounts", value.rowCounts));
	if (!Array.isArray(value.foreignKeys)) problems.push("foreignKeys is not an array");
	else if (!value.foreignKeys.every((fk) => isObject(fk) && typeof fk.table === "string" && typeof fk.name === "string" && typeof fk.definition === "string" && typeof fk.validated === "boolean")) {
		problems.push("foreignKeys holds an entry without table, name, definition and validated");
	}
	// The Temporal part is optional (a server without Temporal has none), but when it is there it is whole: both databases,
	// in the fixed order, each with its dump and row counts.
	if (value.temporal !== undefined) {
		const temporal = value.temporal;
		if (!isObject(temporal) || !Array.isArray(temporal.databases)) problems.push("temporal.databases is not an array");
		else if (temporal.databases.length !== TEMPORAL_DATABASES.length) problems.push(`temporal.databases does not hold exactly ${TEMPORAL_DATABASES.join(", ")}`);
		else {
			TEMPORAL_DATABASES.forEach((database, index) => {
				const entry = (temporal.databases as unknown[])[index];
				if (!isObject(entry) || entry.database !== database) problems.push(`temporal.databases[${index}] is not ${database}`);
				else {
					problems.push(...dumpProblems(`temporal ${database} dump`, entry.dump, temporalDumpName(database), `af-<stamp>-<8 hex>.${database}.dump`));
					problems.push(...countsProblems(`temporal ${database} rowCounts`, entry.rowCounts));
				}
			});
		}
	}
	if (value.eraseList !== undefined) {
		try {
			parseListedErasures(value.eraseList);
		} catch (error) {
			problems.push(error instanceof Error ? error.message : String(error));
		}
	}
	return problems;
};

const dumpProblems =(label: string, dump: unknown, namePattern: RegExp, nameText: string): string[] => {
	if (!isObject(dump)) return [`${label} is missing`];
	const problems: string[] = [];
	if (typeof dump.file !== "string" || !namePattern.test(dump.file)) problems.push(`${label}.file is not an ${nameText} file name`);
	if (typeof dump.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(dump.sha256)) problems.push(`${label}.sha256 is not 64 hex digits`);
	if (typeof dump.bytes !== "number" || !Number.isInteger(dump.bytes) || dump.bytes < 0) problems.push(`${label}.bytes is not a non-negative integer`);
	return problems;
};

const countsProblems = (label: string, counts: unknown): string[] => {
	if (!isObject(counts)) return [`${label} is not an object`];
	if (!Object.values(counts).every((count) => typeof count === "number" && Number.isInteger(count) && count >= 0)) return [`${label} holds a value that is not a non-negative integer`];
	return [];
};

export interface TemporalDumpPath {
	readonly database: string;
	readonly path: string;
	readonly dump: DumpFile;
}

export interface VerifiedBackup {
	readonly manifest: Manifest;
	readonly dumpPath: string;
	// Empty when the backup holds no Temporal section.
	readonly temporalDumps: readonly TemporalDumpPath[];
}

// The problems of one dump file against its manifest entry: not empty, size and sha256 as the manifest says, and the
// checksum file (required, exactly "<64 hex>  <dump file>\n", with the real sum). `label` is "" for the main dump and
// "<database> " for a Temporal one. Throws "dump file missing" when the file cannot be read at all.
const dumpFileProblems = async (dumpPath: string, dump: DumpFile, label: string): Promise<string[]> => {
	const problems: string[] = [];
	let actualSum = "";
	let size = 0;
	try {
		size = (await stat(dumpPath)).size;
		actualSum = await sha256OfFile(dumpPath);
	} catch {
		throw new Error(`${label}dump file missing: ${dumpPath}`);
	}
	if (size === 0) problems.push(`the ${label}dump file is empty`);
	if (dump.bytes !== size) problems.push(`${label}dump size differs from the manifest: ${size} bytes, the manifest says ${dump.bytes}`);
	if (dump.sha256 !== actualSum) problems.push(`checksum mismatch: the ${label}dump differs from the manifest`);
	let sidecar: string | undefined;
	try {
		sidecar = await readFile(`${dumpPath}.sha256`, "utf8");
	} catch {
		problems.push(`${label}checksum file missing: ${dumpPath}.sha256`);
	}
	if (sidecar !== undefined) {
		const match = /^([0-9a-f]{64}) {2}(\S+)\n$/.exec(sidecar);
		if (!match) problems.push(`${label}checksum file is malformed: expected '<64 hex digits>  <dump file>' and a newline`);
		else {
			if (match[2] !== basename(dump.file)) problems.push(`${label}checksum file names ${match[2]}, not ${basename(dump.file)}`);
			if (match[1] !== actualSum) problems.push(`checksum mismatch: the ${label}dump differs from its .sha256 file`);
		}
	}
	return problems;
};

// A manifest with no `temporal` section next to Temporal dump files of the same backup (same <stamp>-<8 hex> as the
// application dump) is a backup that would silently drop the Temporal databases: the section was removed or never
// written. Each such file is a problem. Dumps of other backups in the directory share no stem and are none of this
// manifest's business.
const unlistedTemporalDumps = async (directory: string, manifest: Manifest): Promise<string[]> => {
	const stem = basename(manifest.dump.file).replace(/\.dump$/, "");
	const names = new Set(await readdir(directory));
	return TEMPORAL_DATABASES.map((database) => `${stem}.${database}.dump`)
		.filter((name) => names.has(name))
		.map((name) => `${name} is in the backup directory but the manifest has no temporal section`);
};

// Verifies the files of a backup and returns what restore needs. Rejects with the full list of problems when anything
// is missing or wrong: the manifest (shape and every field), the dump (present, not empty, size and sha256 as the
// manifest says) and the checksum file (required, exactly "<64 hex>  <dump file>\n", with the real sum), and the same
// for each Temporal dump the manifest names. An empty dump is invalid, so it never passes by being the same as an empty
// record. A missing main dump throws at once; a missing Temporal dump is one more problem in the list.
export const verifyBackupFiles = async (manifestPath: string): Promise<VerifiedBackup> => {
	const path = resolve(manifestPath);
	const manifest = await readManifest(path);
	const dumpPath = join(dirname(path), basename(manifest.dump.file));
	const problems = await dumpFileProblems(dumpPath, manifest.dump, "");
	if (manifest.temporal === undefined) problems.push(...(await unlistedTemporalDumps(dirname(path), manifest)));
	const temporalDumps: TemporalDumpPath[] = [];
	for (const entry of manifest.temporal?.databases ?? []) {
		const temporalPath = join(dirname(path), basename(entry.dump.file));
		try {
			problems.push(...(await dumpFileProblems(temporalPath, entry.dump, `${entry.database} `)));
		} catch (error) {
			problems.push(error instanceof Error ? error.message : String(error));
		}
		temporalDumps.push({ database: entry.database, path: temporalPath, dump: entry.dump });
	}
	if (problems.length > 0) throw new Error(problems.join("; "));
	return { manifest, dumpPath, temporalDumps };
};

export interface DumpDigestExpectation {
	readonly sha256: string;
	readonly bytes: number;
}

export interface RestoreDumpHooks {
	// Called right before the dump file is opened for the feed (tests change the file here, after it was verified).
	readonly beforeFeed?: () => Promise<void>;
}

// Streams the dump into pg_restore inside the container (stream pipeline: backpressure, and an error on either side
// ends both) and hashes THE BYTES THAT pg_restore CONSUMES while they pass. The restore counts only when those bytes are
// the ones the manifest names: a file that changed after verifyBackupFiles read it is caught here, because the check
// is on what was consumed, not on an earlier read of the same path. Resolves with an error text ("" on success).
//
// `role` is the account the restore runs as. The application database is restored as the superuser (its dump carries the
// ownership of af_migrator's objects, which only a superuser may set); a Temporal database is restored as af_temporal,
// the role that owns it in the live system, so that a dump holding an object of any other owner is refused here.
export const restoreDump = async (container: string, dumpPath: string, expected: DumpDigestExpectation, hooks: RestoreDumpHooks = {}, database: string = DATABASE, role: string = "af_bootstrap"): Promise<string> => {
	const program = `pg_restore --exit-on-error --no-password -U ${role} -d ${database}`;
	await hooks.beforeFeed?.();
	const child = spawn("docker", execArgs(container, role, program), { stdio: ["pipe", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const exit = new Promise<number | null>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", resolvePromise);
	});
	exit.catch(() => {});
	const [fed, code] = await Promise.allSettled([streamDump(createReadStream(dumpPath), child.stdin), exit]);
	if (code.status === "rejected") return `pg_restore could not run: ${code.reason instanceof Error ? code.reason.message : String(code.reason)}`;
	if (fed.status === "fulfilled" && (fed.value.sha256 !== expected.sha256 || fed.value.bytes !== expected.bytes)) {
		return `checksum mismatch: the dump changed after it was verified (pg_restore consumed ${fed.value.bytes} bytes with sha256 ${fed.value.sha256}, the manifest says ${expected.bytes} bytes and ${expected.sha256})`;
	}
	if (code.value !== 0) return `pg_restore failed (exit ${code.value}): ${stderr.trim()}`;
	if (fed.status === "rejected") return `the dump could not be fed to pg_restore: ${fed.reason instanceof Error ? fed.reason.message : String(fed.reason)}`;
	return "";
};

// The database-level rights that a dump does not carry (it holds neither CREATE DATABASE nor the database's own ACL),
// exactly as init gives them (postgres/init/10-roles.sh); the schema and default-privilege lines are repeated because
// they are idempotent and keep the result the same whatever the dump held.
//
// The two statement groups touch different databases (the connect right lives in `postgres`, the schema rights in the
// application database) and do not depend on each other, so they run side by side.
export const applyDatabaseGrants = async (container: string): Promise<void> => {
	await Promise.all([
		psql(container, "af_bootstrap", [
			`REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC;`,
			`GRANT CONNECT ON DATABASE ${DATABASE} TO af_api, af_control, af_backup, af_reader;`,
		].join("\n"), { database: "postgres" }),
		psql(container, "af_bootstrap", [
			"REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
			"GRANT USAGE ON SCHEMA public TO af_api, af_control, af_backup, af_reader;",
			"ALTER DEFAULT PRIVILEGES FOR ROLE af_migrator IN SCHEMA public GRANT SELECT ON TABLES TO af_backup;",
			"ALTER DEFAULT PRIVILEGES FOR ROLE af_migrator IN SCHEMA public GRANT SELECT ON SEQUENCES TO af_backup;",
		].join("\n")),
	]);
};

// Restores each Temporal dump into its database (made by init, owned by af_temporal) AS af_temporal, the role that owns
// the objects in the live system (deployment.md, "Temporal in backup and recovery"). Resolves with the first error text,
// "" when all went through.
export const restoreTemporalDumps = async (container: string, dumps: readonly TemporalDumpPath[], hooks: RestoreDumpHooks = {}): Promise<string> => {
	for (const entry of dumps) {
		const error = await restoreDump(container, entry.path, entry.dump, hooks, entry.database, TEMPORAL_ROLE);
		if (error) return `${entry.database}: ${error}`;
	}
	return "";
};

// ---- The emergency-erase list (history.md "Emergency erase" and "Restore") ----
//
// Text the owner erased must not become readable again by any path that writes history rows back from outside the live database.
// Those paths are the restore command and the restore check; both finish through completeRestore below, which cannot return without
// the newest erasure list applied. The newest list is the union of four sources (the list only grows: the erasure function appends,
// nothing deletes), so the union is the newest list:
//   0. the erasure file in the backups directory (history/erasure-file.ts): the API writes every erasure there before it reports it
//      done, so an erasure made after the newest backup, with the live database lost, is still in it. A file that exists and cannot
//      be read stops the restore; so does a file named with --erasure-file that is missing.
//   1. the list inside the dump being restored (read from the restored database itself),
//   2. the list that every finished backup of the same directory carries in its manifest (`eraseList`): a restore of an old backup
//      is blanked by the lists of the newer backups beside it,
//   3. the list of the live database being replaced, read when its stack is reachable (an erasure made after the newest backup
//      exists nowhere else).
// What no source holds cannot be applied; with the erasure file kept beside the backups that is only an erasure made while no erasure
// file was configured, and the API refuses an erasure then (docs/agent-factory/recovery.md "Erased text and a restore").

export interface LiveSource {
	readonly project: string;
	// true: a live stack that cannot be read stops the restore; false: it is a note in the result.
	readonly required: boolean;
}

export interface ErasureSources {
	readonly entries: readonly ListedErasure[];
	// A source that exists but cannot be read: the restore must stop (a list that cannot be read is never "empty").
	readonly problems: readonly string[];
	readonly notes: readonly string[];
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// `erasureFile`: a file the caller names (--erasure-file) must exist and be readable; without one, the file the API writes beside the
// backups (history/erasure-file.ts) is read when it exists and must then be readable, and its absence is a note.
export const collectErasures = async (manifestPath: string, live?: LiveSource, erasureFile?: string): Promise<ErasureSources> => {
	const lists: ListedErasure[][] = [];
	const problems: string[] = [];
	const notes: string[] = [];
	const directory = dirname(resolve(manifestPath));
	const filePath = erasureFile === undefined ? erasureFileIn(directory) : resolve(erasureFile);
	try {
		const fromFile = await readErasureFile(filePath);
		if (fromFile) lists.push(fromFile);
		else if (erasureFile !== undefined) problems.push(`the erasure file ${filePath} does not exist; a restore does not run without the erasure file it was told to read`);
		else notes.push(`no erasure file ${filePath} beside the backups: an erasure made after the newest backup is known only to the live database`);
	} catch (error) {
		problems.push(`${reason(error)}; a restore does not run without the newest erasure list: repair or move that file`);
	}
	for (const name of (await readdir(directory)).filter((entry) => MANIFEST_NAME.test(entry)).sort()) {
		try {
			const manifest = JSON.parse(await readFile(join(directory, name), "utf8")) as { eraseList?: unknown };
			if (manifest.eraseList !== undefined) lists.push(parseListedErasures(manifest.eraseList));
		} catch (error) {
			problems.push(`the erasure list of ${name} cannot be read (${reason(error)}); a restore does not run without the newest erasure list: repair or move that backup`);
		}
	}
	if (live) {
		let container: string | undefined;
		try {
			container = await findContainer(live.project);
		} catch (error) {
			if (live.required) problems.push(`the erasure list of the live database cannot be read: ${reason(error)}`);
			else notes.push(`the erasure list of the live database ${live.project} was not read (${reason(error)}): an erasure made after the newest backup in the directory is not applied`);
		}
		if (container) {
			try {
				if ((await psql(container, "af_backup", ERASE_LIST_PRESENT_SQL)) === "t") lists.push(parseListedErasures(JSON.parse(await psql(container, "af_backup", ERASE_LIST_JSON_SQL))));
			} catch (error) {
				problems.push(`the erasure list of the live database ${live.project} cannot be read: ${reason(error)}`);
			}
		}
	}
	return { entries: mergeErasures(...lists), problems, notes };
};

// Blanks again, in the restored database, every row of the union of `entries` and the restored database's own list, and proves it:
// no listed row may stay readable. Returns the problems (empty: applied and proven). A server older than the history tables
// holds no history text, so there is nothing to blank.
export const applyErasures = async (container: string, entries: readonly ListedErasure[]): Promise<string[]> => {
	try {
		if ((await psql(container, "af_bootstrap", HISTORY_PRESENT_SQL)) !== "t") return [];
		const own = (await psql(container, "af_bootstrap", ERASE_LIST_PRESENT_SQL)) === "t" ? parseListedErasures(JSON.parse(await psql(container, "af_bootstrap", ERASE_LIST_JSON_SQL))) : [];
		const all = mergeErasures(entries, own);
		if (all.length === 0) return [];
		await psql(container, "af_bootstrap", blankErasuresSql(all));
		const readable = await psql(container, "af_bootstrap", unblankedErasuresSql(all));
		return readable === "0" ? [] : [`the erasure list was applied but ${readable} listed rows are still readable`];
	} catch (error) {
		return [`the erasure list could not be applied: ${reason(error)}`];
	}
};

// The one pipeline that writes a backup back into an empty server, shared by the restore command and the restore check: the dump,
// the Temporal dumps, the database-level rights, the comparison with the manifest, and then the newest erasure list. It resolves
// with the problems and cannot report success without the list applied and proven (the list comes in `erasures`, a value
// collectErasures made; one that holds a problem stops the restore here too). The comparison runs before the list: applying it adds
// list rows the backup did not have, so the row counts are only comparable before.
export const completeRestore = async (container: string, verified: VerifiedBackup, erasures: ErasureSources, hooks: RestoreDumpHooks = {}): Promise<{ problems: string[]; loaded: boolean }> => {
	if (erasures.problems.length > 0) return { problems: [...erasures.problems], loaded: false };
	const restoreError = await restoreDump(container, verified.dumpPath, verified.manifest.dump, hooks);
	if (restoreError) return { problems: [restoreError], loaded: false };
	// The Temporal databases the backup holds go into the empty ones the new server's init made (owned by af_temporal), restored as af_temporal.
	const temporalError = await restoreTemporalDumps(container, verified.temporalDumps, hooks);
	if (temporalError) return { problems: [temporalError], loaded: false };
	await applyDatabaseGrants(container);
	// `loaded`: the database holds the backup, so the caller may go on with what needs it (the restore check migrates it).
	const problems = await compareRestored(container, verified.manifest);
	problems.push(...(await applyErasures(container, erasures.entries)));
	return { problems, loaded: true };
};

const keyOf = (fk: ForeignKey): string => `${fk.table}|${fk.name}|${fk.definition}`;

// Row counts of one database against the manifest's; `label` prefixes each problem ("" for the application database).
const compareRowCounts = (expectedCounts: Record<string, number>, counts: Record<string, number>, label: string): string[] => {
	const problems: string[] = [];
	const tables = new Set([...Object.keys(expectedCounts), ...Object.keys(counts)]);
	for (const table of [...tables].sort()) {
		const expected = expectedCounts[table];
		const actual = counts[table];
		if (expected === undefined) problems.push(`${label}table ${table} exists after restore but not in the manifest`);
		else if (actual === undefined) problems.push(`${label}table ${table} is missing after restore`);
		else if (expected !== actual) problems.push(`${label}table ${table}: ${expected} rows in the backup, ${actual} after restore`);
	}
	return problems;
};

export const compareCatalog = (manifest: Manifest, counts: Record<string, number>, keys: ForeignKey[]): string[] => {
	const problems = compareRowCounts(manifest.rowCounts, counts, "");
	const expectedKeys = new Set(manifest.foreignKeys.map(keyOf));
	const actualKeys = new Set(keys.map(keyOf));
	for (const key of expectedKeys) if (!actualKeys.has(key)) problems.push(`foreign key missing after restore: ${key}`);
	for (const key of actualKeys) if (!expectedKeys.has(key)) problems.push(`foreign key not in the manifest: ${key}`);
	// A key the backup recorded as NOT VALID restores NOT VALID: that is the same state, not a defect of the restore. Only a
	// key the backup recorded as valid that restores not validated is one.
	const recordedValid = new Map(manifest.foreignKeys.map((fk) => [keyOf(fk), fk.validated]));
	for (const fk of keys) if (!fk.validated && recordedValid.get(keyOf(fk)) === true) problems.push(`foreign key not validated after restore: ${fk.table} ${fk.name}`);
	return problems;
};

// Compares a restored database (read as the superuser over the socket) with the manifest.
export const compareRestored = async (container: string, manifest: Manifest): Promise<string[]> => {
	const problems: string[] = [];
	const major = (versionNum: number): number => Math.floor(versionNum / 10_000);
	// Three independent reads of the restored database: asked side by side, not one after another.
	const [versionText, countsText, keysText, image] = await Promise.all([
		psql(container, "af_bootstrap", "SELECT current_setting('server_version_num');"),
		psql(container, "af_bootstrap", ROW_COUNTS_SQL),
		psql(container, "af_bootstrap", FOREIGN_KEYS_SQL),
		runChecked("docker", ["inspect", "--format", "{{.Config.Image}}", container]),
	]);
	const restoredNum = Number(versionText);
	if (major(restoredNum) !== major(manifest.serverVersionNum)) {
		problems.push(`server major version differs: backup ${manifest.serverVersion}, scratch ${restoredNum}`);
	}
	// The same image, as the manifest names it (tag and digest): another build of the server is another restore target.
	if (image.trim() !== manifest.image) problems.push(`server image differs: backup ${manifest.image}, scratch ${image.trim()}`);
	const counts = JSON.parse(countsText) as Record<string, number>;
	const keys = JSON.parse(keysText) as ForeignKey[];
	problems.push(...compareCatalog(manifest, counts, keys));
	problems.push(...(await compareTemporalRestored(container, manifest)));
	return problems;
};

// Every object of a Temporal database that is not owned by af_temporal (docs/agent-factory/deployment.md "Restore"): the
// live system's Temporal schema tool runs as af_temporal, so a restored object another role owns would be a different
// server than the one the backup came from. System schemas and TOAST tables are not looked at; schema public belongs to
// pg_database_owner (the database's owner) since PostgreSQL 15, which is af_temporal.
// Relations (tables, sequences, views, indexes), functions, types and schemas are checked for their owner, the database
// for its owner, and relations for a privilege granted to anyone but their owner.
export const TEMPORAL_OWNERSHIP_SQL = `
SELECT coalesce(json_agg(problem ORDER BY problem), '[]'::json) FROM (
  SELECT format('%s %s.%s is owned by %s, not ${TEMPORAL_ROLE}',
           CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view'
             WHEN 'm' THEN 'materialized view' WHEN 'i' THEN 'index' WHEN 'I' THEN 'index' WHEN 'f' THEN 'foreign table'
             ELSE 'relation' END, n.nspname, c.relname, pg_get_userbyid(c.relowner)) AS problem
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
     AND c.relkind <> 'c' AND pg_get_userbyid(c.relowner) <> '${TEMPORAL_ROLE}'
  UNION ALL
  SELECT format('function %s.%s is owned by %s, not ${TEMPORAL_ROLE}', n.nspname, p.proname, pg_get_userbyid(p.proowner))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
     AND pg_get_userbyid(p.proowner) <> '${TEMPORAL_ROLE}'
  UNION ALL
  SELECT format('type %s.%s is owned by %s, not ${TEMPORAL_ROLE}', n.nspname, t.typname, pg_get_userbyid(t.typowner))
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
     AND t.typtype IN ('e', 'd', 'r', 'm') AND pg_get_userbyid(t.typowner) <> '${TEMPORAL_ROLE}'
  UNION ALL
  SELECT format('schema %s is owned by %s, not ${TEMPORAL_ROLE}', nspname, pg_get_userbyid(nspowner))
    FROM pg_namespace
   WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%'
     AND pg_get_userbyid(nspowner) NOT IN ('${TEMPORAL_ROLE}', 'pg_database_owner')
  UNION ALL
  SELECT format('database %s is owned by %s, not ${TEMPORAL_ROLE}', datname, pg_get_userbyid(datdba))
    FROM pg_database WHERE datname = current_database() AND pg_get_userbyid(datdba) <> '${TEMPORAL_ROLE}'
  UNION ALL
  SELECT format('relation %s.%s has a privilege granted to %s, not only to ${TEMPORAL_ROLE}', n.nspname, c.relname,
           CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
   WHERE c.relacl IS NOT NULL AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
     AND a.grantee <> c.relowner
) found;`;

// The Temporal databases of a restored server against the manifest's row counts and the owner of their objects (read as
// the superuser over the socket). Nothing to compare when the backup has no Temporal section. A Temporal database that
// has data the manifest does not know, or lost a table it names, is a problem like in the application database; so is an
// object af_temporal does not own.
export const compareTemporalRestored = async (container: string, manifest: Manifest): Promise<string[]> => {
	const problems: string[] = [];
	for (const entry of manifest.temporal?.databases ?? []) {
		const countsText = await psql(container, "af_bootstrap", ROW_COUNTS_SQL, { database: entry.database });
		problems.push(...compareRowCounts(entry.rowCounts, JSON.parse(countsText) as Record<string, number>, `${entry.database}: `));
		const foreign = JSON.parse(await psql(container, "af_bootstrap", TEMPORAL_OWNERSHIP_SQL, { database: entry.database })) as string[];
		problems.push(...foreign.map((problem) => `${entry.database}: ${problem}`));
	}
	return problems;
};

// The URL of the scratch server for the migration runner: af_migrator, its password from the scratch's own secret file.
const migratorUrl = async (scratch: ScratchServer): Promise<string> => {
	const password = (await readFile(join(scratch.secretsDir, "af_migrator"), "utf8")).replace(/[\r\n]+$/, "");
	return `postgres://af_migrator:${encodeURIComponent(password)}@127.0.0.1:${scratch.port}/${DATABASE}`;
};

export const restoreCheck = async (options: RestoreCheckOptions): Promise<RestoreCheckResult> => {
	let verified: VerifiedBackup;
	try {
		verified = await verifyBackupFiles(options.manifestPath);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/^manifest (missing|is )/.test(message) || message.startsWith("dump file missing")) throw error;
		return { ok: false, problems: message.split("; ") };
	}
	// The same newest erasure list as the real restore applies (the lists of the backups beside this one; no live stack is asked: the
	// check proves the backup, and a scratch server is not the place that replaces a live database).
	const erasures = await collectErasures(options.manifestPath);
	if (erasures.problems.length > 0) return { ok: false, problems: [...erasures.problems] };

	// A server the caller passes in is theirs to close; otherwise this check starts its own and removes it.
	let own: ScratchServer | undefined;
	try {
		const scratch = options.scratch ?? (own = await startScratch(options.prefix ?? "af-restore-check", options.composeFiles ?? []));
		await scratch.prepare();
		const { problems, loaded } = await completeRestore(scratch.container, verified, erasures, options.hooks);
		if (!loaded) return { ok: false, problems };
		// The migrations to head, as the live system runs them (db/migrate.ts as af_migrator over TCP): a restored history that
		// does not match the migration files on disk (a changed, missing or out of order migration) fails here, and what the
		// backup was missing is applied and listed. Run after the comparison: it changes the restored data.
		let migrated: string[] = [];
		try {
			migrated = await migrate({ url: await migratorUrl(scratch) });
		} catch (error) {
			problems.push(`migrations to head failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		return { ok: problems.length === 0, problems, migrated };
	} catch (error) {
		return { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
	} finally {
		if (own) await own.close();
	}
};

// A throw-away server this process started itself (own run id, own labels, own secrets). Because the run id proves it is
// ours and it holds nothing of any real stack, it may be emptied again between checks: prepare() gives the next restore
// the same empty, init-made database the first one had.
export interface ScratchServer {
	readonly container: string;
	readonly project: string;
	readonly runId: string;
	/** The host port the server is published on (the migration runner reaches it over TCP as af_migrator). */
	readonly port: number;
	/** The private directory that holds this server's secret files. */
	readonly secretsDir: string;
	prepare(): Promise<void>;
	close(): Promise<void>;
}

// `composeFiles` are the extra compose files of the scratch stack: the caller states them (production passes none, tests pass
// TEST_COMPOSE_FILES), so a scratch server never gets a durability setting by accident.
export const startScratch = async (prefix: string, composeFiles: readonly string[]): Promise<ScratchServer> => {
	const runId = newRunId();
	const project = `${prefix}-${runId}`;
	// A private directory (mkdtemp) whose identity is recorded; the secret files createSecrets writes into it are recorded
	// right after it ran, and cleanup removes exactly those, each by identity, never the whole tree by path.
	const secrets = await OwnedDir.make(tmpdir(), `${prefix}-secrets-`);
	const secretsDir = secrets.path;
	let dirty = false;
	let recorded = false;
	const close = async (): Promise<void> => {
		let failure: unknown;
		try {
			await removeOwned(runId);
		} catch (error) {
			failure = error;
		}
		// createSecrets failed halfway: what it wrote so far is still only this run's, in this private directory.
		if (!recorded) await secrets.adoptChildren();
		const problems = await secrets.remove();
		if (failure !== undefined) throw failure;
		if (problems.length > 0) throw new Error(`secrets directory cleanup left: ${problems.join("; ")}`);
	};
	try {
		createSecrets(secretsDir);
		await secrets.adoptChildren();
		recorded = true;
		const holder: PortHolder = { port: await claimPort(), runId };
		const container = await upOnFreePort(holder, () => startStack({ project, secretsDir, port: holder.port, runId, composeFiles }));
		return {
			container,
			project,
			runId,
			port: holder.port,
			secretsDir,
			close,
			prepare: async () => {
				if (dirty) {
					await psql(container, "af_bootstrap", `DROP DATABASE ${DATABASE} WITH (FORCE); CREATE DATABASE ${DATABASE} OWNER af_migrator;`, { database: "postgres" });
					await psql(container, "af_bootstrap", "CREATE EXTENSION vector;");
					// The Temporal databases are emptied the same way: dropped, then made again by the one file init runs.
					await psql(container, "af_bootstrap", TEMPORAL_DATABASES.map((database) => `DROP DATABASE IF EXISTS ${database} WITH (FORCE);`).join(" "), { database: "postgres" });
					await applyTemporalSql(container);
				}
				dirty = true;
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
};

if (import.meta.main) {
	const usage = "usage: node deploy/backup/restore-check.ts --manifest <manifest file> [--prefix af-restore-check]";
	try {
		const { values } = parseCliArgs(process.argv.slice(2), { flags: { "--manifest": "value", "--prefix": "value" }, required: ["--manifest"] });
		const result = await restoreCheck({ manifestPath: values["--manifest"] as string, prefix: values["--prefix"] });
		if (result.ok) console.log(`restore check passed: checksum, row counts, foreign keys and image match the backup (the Temporal databases and their owner too, when it holds them); migrations to head ran (${result.migrated?.length ?? 0} applied)`);
		else {
			console.error("restore check FAILED:");
			for (const problem of result.problems) console.error(`  - ${problem}`);
			process.exitCode = 1;
		}
	} catch (error) {
		reportCliFailure(error, "restore check FAILED", usage);
	}
}
