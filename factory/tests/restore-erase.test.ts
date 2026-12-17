// history.md "Emergency erase" and "Restore": text the owner erased must not become readable again by any path that writes
// history rows back from outside the live database (the restore command and the restore check, which share one pipeline).
// The class: a restore from a backup older than an erasure must still apply the newest erasure list.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createApiServer } from "../api/server.ts";
import { registerAllHandlers } from "../api/handlers/register-all.ts";
import { createRepo } from "../db/repo/index.ts";
import { erasureFileIn } from "../history/erasure-file.ts";
import { backup, type BackupResult } from "../deploy/backup/backup.ts";
import { restoreCheck, startScratch, type ScratchServer } from "../deploy/backup/restore-check.ts";
import { restore } from "../deploy/backup/restore.ts";
import { findContainer, psql } from "../deploy/lib.ts";
import { migrate } from "../db/migrate.ts";
import { TEST_COMPOSE_FILES } from "./compose-files.ts";
import { Cleanups, createTestStack, leftovers, newSecretsDir, trackedProject, type TestStack } from "./helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { TEST_CALL_KEY } from "./test-call-key.ts";

// Invented sample texts (never from real data); neither matches a secret pattern, so the write layer accepts them.
const ERASED_TEXT = "lantern-key-handover-zebra-quartz";
const KEPT_TEXT = "harbor-schedule-meadow-pebble";
const CHRONICLE_TEXT = "chronicle-note-velvet-anchor";

// The gap this closes: text erased after the newest backup, then the live database lost. No database and no manifest names the id, so
// only the erasure file the API wrote beside the backups at the time of the erasure (history.md "Emergency erase") can keep it blank.
describe("an erasure made after the newest backup survives the loss of the live database", () => {
	const cleanups = new Cleanups();
	const ids = { erased: randomUUID(), kept: randomUUID() };
	const TEXT = "copper-lighthouse-verdant-ember";
	const KEPT = "walnut-ferry-timetable-sparrow";
	let work: string;
	let backupsDir: string;
	let restoreSecrets: string;
	let b: BackupResult;
	const readable = (container: string, text: string): Promise<string> => psql(container, "af_migrator", `SELECT count(*) FROM history_events WHERE rationale LIKE '%${text}%';`);
	// The files of backup b, without anything else of the directory (above all without the erasure file).
	const copyBackupTo = async (directory: string): Promise<string> => {
		const stem = basename(b.dumpPath, ".dump");
		for (const file of (await readdir(backupsDir)).filter((name) => name.startsWith(stem))) await copyFile(join(backupsDir, file), join(directory, file));
		return join(directory, basename(b.manifestPath));
	};

	before(async () => {
		const scratchDir = await makeScratch("af-test-erasure-file-restore-");
		cleanups.add(() => disposeScratch(scratchDir));
		work = scratchDir.path;
		backupsDir = join(work, "backups");
		// A secrets directory of its own for the restore: the live stack's goes with the stack.
		restoreSecrets = await newSecretsDir(cleanups);
		const live = await createTestStack();
		cleanups.add(() => live.dispose());
		const password = (await live.secret("af_migrator")).trim();
		const url = `postgres://af_migrator:${encodeURIComponent(password)}@127.0.0.1:${live.port}/agent_factory`;
		await migrate({ url });
		const sql = postgres(url);
		try {
			await sql`INSERT INTO history_events(id, initiator_kind, initiator_id, kind, rationale) VALUES (${ids.erased}, 'human', 'owner-1', 'own_initiative', ${TEXT})`;
			await sql`INSERT INTO history_events(id, initiator_kind, initiator_id, kind, rationale) VALUES (${ids.kept}, 'human', 'owner-1', 'own_initiative', ${KEPT})`;
			// The newest (and only) backup holds the text; the erasure comes after it, through the API.
			b = await backup({ project: live.project, target: backupsDir });
			const repo = createRepo(drizzle(sql));
			const ownerId = randomUUID(), prefix = `own${randomUUID().slice(0, 6)}`, secret = randomUUID();
			await sql`INSERT INTO owners (id, name, telegram_user_id) VALUES (${ownerId}, 'Test owner', 77)`;
			await repo.tokens.create({ id: randomUUID(), role: "owner", prefix, tokenHash: createHash("sha256").update(secret).digest("hex"), ownerId } as never);
			await repo.settings.set("confirm.windowSeconds", 60, ownerId);
			const api = createApiServer({ tokens: repo.tokens, clock: () => new Date() });
			registerAllHandlers(api, repo, { callKey: TEST_CALL_KEY, now: () => new Date(), erasureFile: erasureFileIn(backupsDir) });
			const base = `http://127.0.0.1:${(await api.listen(0)).port}`;
			try {
				const post = async (headers: Record<string, string>) => {
					const res = await fetch(`${base}/history/erase`, { method: "POST", headers: { authorization: `Bearer afk_${prefix}_${secret}`, "content-type": "application/json", "idempotency-key": randomUUID(), ...headers }, body: JSON.stringify({ table: "history_events", id: ids.erased, reason: "secret" }) });
					return { status: res.status, body: (await res.json()) as { confirmation_id?: string; nonce?: string } };
				};
				const first = await post({});
				assert.equal(first.status, 409);
				assert.equal((await post({ "x-confirm": `${first.body.confirmation_id}.${first.body.nonce}` })).status, 200);
			} finally {
				await api.close();
			}
			assert.equal(await readable(live.container, TEXT), "0", "the live database is blank after the erasure");
		} finally {
			await sql.end();
		}
		// The live database is lost: its stack, volume and secrets go. Nothing but the backups directory is left.
		await live.dispose();
	});
	after(() => cleanups.runAll());

	it("restoring the older backup, with the live stack gone, leaves the erased text blank and its tombstone in place", async () => {
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath: b.manifestPath, secretsDir: restoreSecrets, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.deepEqual(result.problems, []);
		const container = await findContainer(result.project);
		assert.equal(await readable(container, TEXT), "0");
		assert.equal(await psql(container, "af_migrator", `SELECT rationale IS NULL, erased_at IS NOT NULL, erase_reason FROM history_events WHERE id = '${ids.erased}';`), "t|t|secret");
		assert.equal(await readable(container, KEPT), "1", "a row that was never erased keeps its text");
	});

	it("the same restore without the erasure file brings the text back: the file is what keeps it blank", async () => {
		const bare = await makeScratch("af-test-erasure-file-bare-");
		cleanups.add(() => disposeScratch(bare));
		const manifestPath = await copyBackupTo(bare.path);
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath, secretsDir: restoreSecrets, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.deepEqual(result.problems, []);
		assert.equal(await readable(await findContainer(result.project), TEXT), "1");
	});

	it("a restore stops, and serves nothing, when the erasure file beside the backups cannot be read", async () => {
		const damaged = await makeScratch("af-test-erasure-file-damaged-");
		cleanups.add(() => disposeScratch(damaged));
		const manifestPath = await copyBackupTo(damaged.path);
		await writeFile(erasureFileIn(damaged.path), "{ half a list");
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath, secretsDir: restoreSecrets, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /erasure file/);
		assert.deepEqual(await leftovers(runId), []);
	});

	it("a restore stops when the erasure file it was told to read is missing, and reads it from where it was told", async () => {
		const bare = await makeScratch("af-test-erasure-file-named-");
		cleanups.add(() => disposeScratch(bare));
		const manifestPath = await copyBackupTo(bare.path);
		const missing = await restore({ manifestPath, secretsDir: restoreSecrets, runId: trackedProject(cleanups).runId, composeFiles: TEST_COMPOSE_FILES, erasureFile: join(bare.path, "elsewhere.json") });
		assert.equal(missing.ok, false);
		assert.match(missing.problems.join("\n"), /does not exist/);
		const { runId } = trackedProject(cleanups);
		const named = await restore({ manifestPath, secretsDir: restoreSecrets, runId, composeFiles: TEST_COMPOSE_FILES, erasureFile: erasureFileIn(backupsDir) });
		assert.deepEqual(named.problems, []);
		assert.equal(await readable(await findContainer(named.project), TEXT), "0");
	});
});

describe("restore applies the newest erasure list", () => {
	let old: TestStack;
	let work: string;
	let backupsDir: string;
	let first: BackupResult;
	let second: BackupResult;
	const cleanups = new Cleanups();
	const ids = { erased: randomUUID(), kept: randomUUID(), entry: randomUUID() };

	const readable = (container: string, text: string): Promise<string> =>
		psql(container, "af_migrator", `SELECT (SELECT count(*) FROM history_events WHERE rationale LIKE '%${text}%') + (SELECT count(*) FROM chronicle_entries WHERE text LIKE '%${text}%');`);
	const tombstone = (container: string, id: string): Promise<string> =>
		psql(container, "af_migrator", `SELECT rationale IS NULL, erased_at IS NOT NULL, erased_by, erase_reason FROM history_events WHERE id = '${id}';`);
	const inList = (container: string, id: string): Promise<string> => psql(container, "af_migrator", `SELECT count(*) FROM history_erase_list WHERE target_id = '${id}';`);

	before(async () => {
		const scratchDir = await makeScratch("af-test-restore-erase-");
		cleanups.add(() => disposeScratch(scratchDir));
		work = scratchDir.path;
		backupsDir = join(work, "backups");
		old = await createTestStack();
		const password = (await old.secret("af_migrator")).trim();
		await migrate({ url: `postgres://af_migrator:${encodeURIComponent(password)}@127.0.0.1:${old.port}/agent_factory` });
		await psql(old.container, "af_api", [
			`INSERT INTO history_events(id, initiator_kind, initiator_id, kind, rationale) VALUES ('${ids.erased}', 'human', 'owner-1', 'own_initiative', '${ERASED_TEXT}');`,
			`INSERT INTO history_events(id, initiator_kind, initiator_id, kind, rationale) VALUES ('${ids.kept}', 'human', 'owner-1', 'own_initiative', '${KEPT_TEXT}');`,
			`INSERT INTO chronicle_entries(id, author_kind, author_id, text) VALUES ('${ids.entry}', 'human', 'owner-1', '${CHRONICLE_TEXT}');`,
		].join("\n"));
		// The backup B1 holds all three texts; the erasure comes after it.
		first = await backup({ project: old.project, target: backupsDir });
		await psql(old.container, "af_api", `SELECT af_history_erase('history_events', '${ids.erased}', 'secret', 'owner-1'); SELECT af_history_erase('chronicle_entries', '${ids.entry}', 'personal_data', 'owner-1');`);
	});
	after(async () => {
		try {
			await old?.dispose();
		} finally {
			await cleanups.runAll();
		}
	});

	it("the setup: the live database is blank and its list names both rows; the backup before the erasure carries no list entry", async () => {
		assert.equal(await readable(old.container, ERASED_TEXT), "0");
		assert.equal(await readable(old.container, CHRONICLE_TEXT), "0");
		assert.equal(await inList(old.container, ids.erased), "1");
		assert.equal(await readable(old.container, KEPT_TEXT), "1");
	});

	it("backup, erase, restore from that backup with the live stack: the erased text is not readable, the tombstone is there", async () => {
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath: first.manifestPath, secretsDir: old.secretsDir, runId, composeFiles: TEST_COMPOSE_FILES, liveProject: old.project, requireLive: true });
		assert.deepEqual(result.problems, []);
		assert.equal(result.ok, true);
		const container = await findContainer(result.project);
		assert.equal(await readable(container, ERASED_TEXT), "0");
		assert.equal(await readable(container, CHRONICLE_TEXT), "0");
		assert.equal(await tombstone(container, ids.erased), "t|t|owner-1|secret");
		assert.equal(await psql(container, "af_migrator", `SELECT text IS NULL, erased_at IS NOT NULL, erase_reason FROM chronicle_entries WHERE id = '${ids.entry}';`), "t|t|personal_data");
		assert.equal(await readable(container, KEPT_TEXT), "1", "a row that was never erased keeps its text");
		assert.equal(await inList(container, ids.erased), "1");
	});

	it("erasure after backup B, restore B with no live stack but a newer backup in the directory: still blank", async () => {
		second = await backup({ project: old.project, target: backupsDir });
		const { runId } = trackedProject(cleanups);
		// The first backup is restored; the list that blanks it comes from the manifest of the newer backup beside it.
		const result = await restore({ manifestPath: first.manifestPath, secretsDir: old.secretsDir, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.deepEqual(result.problems, []);
		const container = await findContainer(result.project);
		assert.equal(await readable(container, ERASED_TEXT), "0");
		assert.equal(await readable(container, CHRONICLE_TEXT), "0");
		assert.equal(await tombstone(container, ids.erased), "t|t|owner-1|secret");
	});

	it("the manifest of a backup carries the erasure list", async () => {
		const manifest = JSON.parse(await readFile(second.manifestPath, "utf8")) as { eraseList?: { targetId: string }[] };
		assert.deepEqual(manifest.eraseList?.map((entry) => entry.targetId).sort(), [ids.erased, ids.entry].sort());
		const before = JSON.parse(await readFile(first.manifestPath, "utf8")) as { eraseList?: unknown[] };
		assert.deepEqual(before.eraseList, [], "a backup before any erasure carries an empty list");
	});

	it("restore aborts and serves nothing when a backup beside it carries an erasure list that cannot be read", async () => {
		const broken = await makeScratch("af-test-restore-erase-broken-");
		cleanups.add(() => disposeScratch(broken));
		// Every file of the first backup (the dump, its checksum, the Temporal dumps, the manifest), none of the later ones.
		const stem = basename(first.dumpPath, ".dump");
		for (const file of (await readdir(backupsDir)).filter((name) => name.startsWith(stem))) await copyFile(join(backupsDir, file), join(broken.path, file));
		const sibling = JSON.parse(await readFile(second.manifestPath, "utf8")) as Record<string, unknown>;
		sibling.eraseList = [{ targetTable: "history_events", targetId: "not-a-uuid", reason: "secret", erasedBy: "owner-1", erasedAt: "2030-01-01T00:00:00Z" }];
		await writeFile(join(broken.path, "af-20300101T000000Z-deadbeef.manifest.json"), JSON.stringify(sibling));
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath: join(broken.path, basename(first.manifestPath)), secretsDir: old.secretsDir, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /erasure list/);
		assert.deepEqual(await leftovers(runId), []);
	});

	it("restore check applies the list too (it uses the same pipeline)", async () => {
		const scratch: ScratchServer = await startScratch("af-test-erase-check", TEST_COMPOSE_FILES);
		cleanups.add(() => scratch.close());
		const result = await restoreCheck({ manifestPath: first.manifestPath, scratch, composeFiles: TEST_COMPOSE_FILES });
		assert.deepEqual(result.problems, []);
		assert.equal(await readable(scratch.container, ERASED_TEXT), "0");
		assert.equal(await tombstone(scratch.container, ids.erased), "t|t|owner-1|secret");
	});

	it("restore aborts and serves nothing when the erasure list cannot be applied", async () => {
		// A backup whose schema lost the blanking function: the list is known and cannot be applied.
		await psql(old.container, "af_migrator", "DROP FUNCTION af_history_blank(text, uuid, text, text, timestamptz);");
		const third = await backup({ project: old.project, target: backupsDir });
		const { runId } = trackedProject(cleanups);
		const result = await restore({ manifestPath: third.manifestPath, secretsDir: old.secretsDir, runId, composeFiles: TEST_COMPOSE_FILES });
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /erasure list/);
		assert.deepEqual(await leftovers(runId), []);
	});
});
