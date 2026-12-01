import assert from "node:assert/strict";
import { spawnSyncHidden as spawnSync } from "../process-hygiene/hidden-process.ts";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { OwnedDir } from "../deploy/owned.ts";
import { migrate } from "../db/migrate.ts";
import { connectBench, databaseBench } from "./database-bench.ts";

const bench = databaseBench(import.meta.url);
let owned: OwnedDir;
let dir: string;
const file = async (name: string, sql: string) => {
	await writeFile(join(dir, name), sql);
	await owned.files.adopt(join(dir, name)); // written by this test into its own directory; a file recorded already keeps its first identity
};

describe("migrations", () => {
	beforeEach(async () => {
		owned = await OwnedDir.make(tmpdir(), "af-migrate-");
		dir = owned.path;
		const sql = connectBench((await bench).migratorUrl);
		try { await sql`DROP TABLE IF EXISTS public.af_test_migration, public.af_migrations`; } finally { await sql.end(); }
	});
	afterEach(async () => { assert.deepEqual(await owned.remove(), []); });
	const run = async () => migrate({ url: (await bench).migratorUrl, migrationsDir: dir });

	it("applies files in order and a second run is a no-op", async () => {
		await file("0002_second.sql", "INSERT INTO af_test_migration VALUES (2);");
		await file("0001_first.sql", "CREATE TABLE af_test_migration (id int); INSERT INTO af_test_migration VALUES (1);");
		assert.deepEqual(await run(), ["0001_first.sql", "0002_second.sql"]);
		assert.deepEqual(await run(), []);
		const sql = connectBench((await bench).migratorUrl);
		try { assert.deepEqual((await sql`SELECT id FROM af_test_migration ORDER BY id`).map((row) => row.id), [1, 2]); } finally { await sql.end(); }
	});
	it("refuses changed or renamed applied files and missing history", async () => {
		await file("0001_first.sql", "SELECT 1;");
		await run();
		await file("0001_first.sql", "SELECT 2;");
		await assert.rejects(run(), /checksum/i);
		assert.equal(await owned.files.remove(join(dir, "0001_first.sql")), "removed");
		await assert.rejects(run(), /missing|history/i);
		await file("0001_other.sql", "SELECT 1;");
		await assert.rejects(run(), /name|history/i);
	});
	it("refuses gaps and duplicate numbers before executing SQL", async () => {
		await file("0002_second.sql", "SELECT 1;");
		await assert.rejects(run(), /gap/i);
		await file("0001_first.sql", "SELECT 1;");
		await file("0001_duplicate.sql", "SELECT 1;");
		await assert.rejects(run(), /duplicate/i);
	});
	it("refuses a non-prefix applied history", async () => {
		await file("0001_first.sql", "SELECT 1;");
		await file("0002_second.sql", "SELECT 2;");
		await run();
		const sql = connectBench((await bench).migratorUrl);
		try { await sql`DELETE FROM public.af_migrations WHERE number = 1`; } finally { await sql.end(); }
		await assert.rejects(run(), /order|history/i);
	});
	it("serializes concurrent runs and records each file once", async () => {
		await file("0001_first.sql", "CREATE TABLE af_test_migration (id int); INSERT INTO af_test_migration VALUES (1);");
		const results = await Promise.all([run(), run()]);
		assert.deepEqual(results.map((result) => result.length).sort(), [0, 1]);
		const sql = connectBench((await bench).migratorUrl);
		try { assert.equal((await sql`SELECT count(*)::int AS count FROM af_test_migration`)[0]?.count, 1); } finally { await sql.end(); }
	});
	it("rolls back a failed file", async () => {
		await file("0001_first.sql", "CREATE TABLE af_test_migration (id int); SELECT 1/0;");
		await assert.rejects(run());
		const sql = connectBench((await bench).migratorUrl);
		try { assert.equal((await sql`SELECT to_regclass('public.af_test_migration') AS name`)[0]?.name, null); } finally { await sql.end(); }
	});
});

it("rejects invalid CLI arguments with status 2", () => {
	const result = spawnSync(process.execPath, [fileURLToPath(new URL("../db/migrate.ts", import.meta.url)), "--unknown"], { encoding: "utf8" });
	assert.equal(result.status, 2);
});
