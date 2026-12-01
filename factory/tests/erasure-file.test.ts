// history.md "Emergency erase": the erasure file kept beside the backups. An erasure is written there, durably and whole, before it is
// reported done; the restore unites the file with its other sources and stops when the file cannot be read. No server is started.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { collectErasures } from "../deploy/backup/restore-check.ts";
import type { ListedErasure } from "../history/erase-list.ts";
import { ERASURE_FILE_NAME, erasureFileIn, readErasureFile, recordErasures } from "../history/erasure-file.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const entry = (over: Partial<ListedErasure> = {}): ListedErasure => ({ targetTable: "history_events", targetId: randomUUID(), reason: "secret", erasedBy: "owner-1", erasedAt: "2030-01-01T10:00:00.123456+00:00", ...over });
const MANIFEST = "af-20300101T000000Z-0123abcd.manifest.json";

describe("the erasure file", () => {
	let dir: Awaited<ReturnType<typeof makeScratch>>;
	let n = 0;
	before(async () => {
		dir = await makeScratch("af-test-erasure-file-");
	});
	after(() => disposeScratch(dir));
	// One directory (and one file) per test, inside the scratch.
	const fresh = async (): Promise<{ directory: string; file: string }> => {
		const directory = join(dir.path, `case-${n++}`);
		await mkdir(directory);
		return { directory, file: erasureFileIn(directory) };
	};

	it("is made on the first erasure, holds the ids, reasons and who erased, and adds later ones without losing the first", async () => {
		const { file } = await fresh();
		const one = entry(), two = entry({ targetTable: "chronicle_entries", reason: "personal_data", erasedAt: "2030-01-02T10:00:00Z" });
		assert.equal(await readErasureFile(file), undefined, "no file before the first erasure");
		await recordErasures(file, [one]);
		await recordErasures(file, [two]);
		await recordErasures(file, [one]);
		const list = await readErasureFile(file);
		assert.deepEqual(list?.map((item) => item.targetId), [one.targetId, two.targetId]);
		assert.deepEqual(Object.keys(JSON.parse(await readFile(file, "utf8"))[0]).sort(), ["erasedAt", "erasedBy", "reason", "targetId", "targetTable"]);
	});

	it("keeps every entry of erasures that run at once", async () => {
		const { file } = await fresh();
		const entries = Array.from({ length: 12 }, () => entry());
		await Promise.all(entries.map((item) => recordErasures(file, [item])));
		assert.deepEqual((await readErasureFile(file))?.map((item) => item.targetId).sort(), entries.map((item) => item.targetId).sort());
	});

	it("fails, and leaves nothing, when the file cannot be written (its directory is missing)", async () => {
		const { directory } = await fresh();
		const file = erasureFileIn(join(directory, "no-such-directory"));
		await assert.rejects(recordErasures(file, [entry()]));
		assert.equal(await readErasureFile(erasureFileIn(directory)), undefined);
	});

	it("never replaces a file that is not a whole list: the write fails and the file stays as it was", async () => {
		const { file } = await fresh();
		await writeFile(file, "{ half a list");
		await assert.rejects(recordErasures(file, [entry()]), /not a well-formed list/);
		assert.equal(await readFile(file, "utf8"), "{ half a list");
	});

	it("a file that cannot be read (a directory in its place) is an error, not an empty list", async () => {
		const { file } = await fresh();
		await mkdir(file);
		await assert.rejects(readErasureFile(file), /cannot be read/);
		await assert.rejects(recordErasures(file, [entry()]));
	});
});

describe("the restore reads the erasure file", () => {
	let dir: Awaited<ReturnType<typeof makeScratch>>;
	let n = 0;
	before(async () => {
		dir = await makeScratch("af-test-erasure-file-restore-");
	});
	after(() => disposeScratch(dir));
	const fresh = async (): Promise<{ directory: string; manifest: string; file: string }> => {
		const directory = join(dir.path, `case-${n++}`);
		await mkdir(directory);
		await writeFile(join(directory, MANIFEST), JSON.stringify({ eraseList: [] }));
		return { directory, manifest: join(directory, MANIFEST), file: join(directory, ERASURE_FILE_NAME) };
	};

	it("unites the file with the lists of the manifests: an erasure only the file knows is applied", async () => {
		const { directory, manifest, file } = await fresh();
		const inManifest = entry(), onlyInFile = entry({ targetTable: "chronicle_entries", reason: "personal_data" });
		await writeFile(join(directory, "af-20300102T000000Z-89abcdef.manifest.json"), JSON.stringify({ eraseList: [inManifest] }));
		await recordErasures(file, [onlyInFile]);
		const found = await collectErasures(manifest);
		assert.deepEqual(found.problems, []);
		assert.deepEqual(found.entries.map((item) => item.targetId).sort(), [inManifest.targetId, onlyInFile.targetId].sort());
	});

	it("a file that exists and cannot be read stops the restore, whether it is the one beside the backups or the one named", async () => {
		const { manifest, file, directory } = await fresh();
		await writeFile(file, "{ half a list");
		assert.match((await collectErasures(manifest)).problems.join("\n"), /erasure file .* not a well-formed list/);
		await mkdir(join(directory, "unreadable"));
		assert.match((await collectErasures(manifest, undefined, join(directory, "unreadable"))).problems.join("\n"), /erasure file .* cannot be read/);
	});

	it("a file that is named and missing stops the restore; one that is not named and missing is a note", async () => {
		const { manifest, directory } = await fresh();
		const named = await collectErasures(manifest, undefined, join(directory, "named-erasures.json"));
		assert.match(named.problems.join("\n"), /does not exist/);
		const unnamed = await collectErasures(manifest);
		assert.deepEqual(unnamed.problems, []);
		assert.match(unnamed.notes.join("\n"), /no erasure file/);
	});
});
