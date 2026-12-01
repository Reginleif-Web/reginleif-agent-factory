// The documented recovery, end to end (docs/agent-factory/recovery.md): a backup of a stack that holds tables, rows, a
// foreign key, a vector column and rights for every account is restored into a NEW project beside the old one, and every
// account can do there what it could do before. Also: the restore always makes a new, generated project, refuses a taken
// name, a damaged backup and a manifest that is not the completion marker, and the old stack is never touched.
import assert from "node:assert/strict";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { backup, type BackupResult } from "../deploy/backup/backup.ts";
import { restore } from "../deploy/backup/restore.ts";
import { freePort, findContainer, psql, PsqlSession, tryPsql } from "../deploy/lib.ts";
import { TEST_COMPOSE_FILES } from "./compose-files.ts";
import { Cleanups, createTestStack, leftovers, trackedProject, type TestStack } from "./helpers.ts";
import { createNetwork } from "./owned-docker.ts";
import { behaviour, PROBES, ROLES, statementsOf } from "./role-probes.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

describe("recovery into a new project", () => {
	let old: TestStack;
	let work: string;
	let backupResult: BackupResult;
	let before_: Record<string, string[]>;
	let newRun = "";
	let newProject = "";
	let newPort = 0;
	const cleanups = new Cleanups();

	before(async () => {
		const scratchDir = await makeScratch("af-test-recovery-");
		cleanups.add(() => disposeScratch(scratchDir));
		work = scratchDir.path;
		old = await createTestStack();
		const c = old.container;
		await psql(c, "af_migrator", [
			"CREATE TABLE parent (id int PRIMARY KEY, name text);",
			"CREATE TABLE child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES parent (id));",
			"CREATE TABLE items (id int PRIMARY KEY, embedding vector(3));",
			"INSERT INTO parent SELECT g, 'p' || g FROM generate_series(1, 30) g;",
			"INSERT INTO child SELECT g, 1 + g % 30 FROM generate_series(1, 90) g;",
			"INSERT INTO items VALUES (1, '[1,2,3]'), (2, '[4,5,6]');",
			"GRANT SELECT, INSERT, DELETE ON parent TO af_api;",
			"GRANT SELECT ON child TO af_api, af_control;",
			"GRANT SELECT, UPDATE ON child TO af_control;",
			"GRANT SELECT ON parent TO af_control, af_reader;",
			"GRANT SELECT ON child TO af_reader;",
		].join("\n"));
		before_ = await behaviour(c);
		backupResult = await backup({ project: old.project, target: join(work, "backups") });
		// The new project is registered for removal before it exists (its name only; removal of nothing is a no-op).
		newPort = await freePort();
		({ runId: newRun } = trackedProject(cleanups));
	});
	after(async () => {
		try {
			await old?.dispose();
		} finally {
			// independent of the old stack's removal: a failure there must not skip the new project's removal
			await cleanups.runAll();
		}
	});

	it("the old stack behaves as the probes expect (so the comparison below is meaningful)", () => {
		assert.deepEqual(before_.af_api, ["ok:30", "ok:", "ok:90", "denied"]);
		assert.deepEqual(before_.af_backup, ["ok:30", "ok:2", "denied"]);
		assert.deepEqual(before_.af_reader, ["ok:30", "ok:90", "denied"]);
		assert.equal(before_.af_migrator?.[2], "ok:1");
	});

	// The probes of different accounts run side by side, so a count another account takes at any moment must be the same:
	// after EVERY statement of every probe (a held-open session, the observer asks in between) nothing is visible.
	// This pins the window deterministically; an INSERT committed before its DELETE shows up here as 31 rows.
	it("no statement of any probe leaves a change visible to another account, whatever the timing", async () => {
		const observer = new PsqlSession(old.container, "af_reader");
		try {
			for (const role of ROLES) {
				for (const probe of PROBES[role]) {
					const session = new PsqlSession(old.container, role);
					try {
						let done = "";
						for (const statement of statementsOf(probe)) {
							// A SELECT only reads; the rest print nothing, so a one-line sync marks that the statement was processed.
							if (/^SELECT/i.test(statement)) continue;
							session.execute(statement);
							try {
								await session.query("SELECT 'sync';");
							} catch {
								break; // refused: ON_ERROR_STOP ended the session, and its open transaction rolled back
							}
							done += `${statement} `;
							assert.equal(await observer.query("SELECT (SELECT count(*) FROM parent) || '/' || (SELECT count(*) FROM child);"), "30/90", `${role} after: ${done}`);
						}
					} finally {
						await session.close();
					}
				}
			}
		} finally {
			await observer.close();
		}
	});

	it("restores into a new project, verified, and every account behaves as before", async () => {
		const result = await restore({ manifestPath: backupResult.manifestPath, secretsDir: old.secretsDir, port: newPort, runId: newRun, composeFiles: TEST_COMPOSE_FILES });
		assert.deepEqual(result.problems, []);
		assert.equal(result.ok, true);
		// The name is generated from the run id; nobody can point the command at an existing project.
		assert.match(result.project, /^agent-factory-restored-[0-9a-f]{12}$/);
		assert.notEqual(result.project, old.project);
		newProject = result.project;
		const container = await findContainer(newProject);
		assert.notEqual(container, old.container);
		assert.deepEqual(await behaviour(container), before_);
		// Data, the vector column and the foreign key came across.
		assert.equal(await psql(container, "af_backup", "SELECT embedding <-> '[4,5,6]' FROM items WHERE id = 2;"), "0");
		const fk = await psql(container, "af_backup", "SELECT convalidated FROM pg_constraint WHERE contype = 'f';");
		assert.equal(fk, "t");
		const fkRefused = await tryPsql(container, "af_migrator", "INSERT INTO child VALUES (9999, 424242);");
		assert.notEqual(fkRefused.code, 0);
		assert.match(fkRefused.stderr, /foreign key/);
	});

	it("the old stack was not touched", async () => {
		assert.equal(await psql(old.container, "af_backup", "SELECT count(*) FROM parent;"), "30");
		assert.deepEqual(await behaviour(old.container), before_);
	});

	it("refuses a name that is already taken in any way and creates nothing", async () => {
		// Occupy the generated name with a labelled network (labelled with ANOTHER run id, so cleanup is exact).
		const { runId: squatter } = trackedProject(cleanups);
		const { runId: victim } = trackedProject(cleanups);
		const name = `agent-factory-restored-${victim}_squat`;
		await createNetwork(squatter, name);
		const result = await restore({ manifestPath: backupResult.manifestPath, secretsDir: old.secretsDir, runId: victim, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /refused: agent-factory-restored-.* already exists/);
		assert.deepEqual(await leftovers(victim), []);
		assert.equal(await psql(old.container, "af_backup", "SELECT count(*) FROM parent;"), "30");
	});

	it("refuses a damaged backup before creating anything", async () => {
		const missing = join(work, "backups", "af-20000101T000000Z-00000000.manifest.json");
		const result = await restore({ manifestPath: missing, secretsDir: old.secretsDir, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /manifest missing/);
		assert.deepEqual(await leftovers(result.runId), []);
	});

	it("refuses a manifest that is not the final completion marker", async () => {
		const partial = await restore({ manifestPath: `${backupResult.manifestPath}.partial`, secretsDir: old.secretsDir, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(partial.ok, false);
		assert.match(partial.problems.join("\n"), /\.partial/);
		const renamed = join(work, "backups", "manifest.json");
		await copyFile(backupResult.manifestPath, renamed);
		const odd = await restore({ manifestPath: renamed, secretsDir: old.secretsDir, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(odd.ok, false);
		assert.match(odd.problems.join("\n"), /its name is not af-/);
	});
});
