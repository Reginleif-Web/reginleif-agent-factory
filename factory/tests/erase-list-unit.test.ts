// The erasure list outside a database (history.md "Restore"): parsing, the union that makes "the newest list", the SQL that applies it, and
// the sources collectErasures reads. No server is started; a live project that does not exist is the only call to docker.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { collectErasures } from "../deploy/backup/restore-check.ts";
import { blankErasuresSql, mergeErasures, parseListedErasures, type ListedErasure } from "../history/erase-list.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const entry = (over: Partial<ListedErasure> = {}): ListedErasure => ({ targetTable: "history_events", targetId: randomUUID(), reason: "secret", erasedBy: "owner-1", erasedAt: "2030-01-01T10:00:00.123456+00:00", ...over });
const MANIFEST = (stamp: string) => `af-${stamp}-0123abcd.manifest.json`;

describe("erasure list parsing and union", () => {
	it("refuses everything that is not a well-formed list, and reads a good one", () => {
		const good = entry();
		assert.deepEqual(parseListedErasures([good]), [good]);
		for (const bad of [null, {}, [null], [{ ...good, targetTable: "audit_log" }], [{ ...good, targetId: "nope" }], [{ ...good, reason: "other" }], [{ ...good, erasedBy: "" }], [{ ...good, erasedAt: "yesterday" }]]) {
			assert.throws(() => parseListedErasures(bad), /erasure list/);
		}
	});

	it("the union has one entry per row, the earliest erasure wins, in time order", () => {
		const a = entry({ erasedAt: "2030-01-01T10:00:00Z" });
		const later = { ...a, erasedAt: "2030-02-01T10:00:00Z", erasedBy: "owner-2" };
		const b = entry({ erasedAt: "2029-12-01T10:00:00Z" });
		assert.deepEqual(mergeErasures([later], [a, b], [a]), [b, a]);
	});

	it("the applying SQL doubles a quote in the name of the erasing person (no way out of the literal)", () => {
		const sql = blankErasuresSql([entry({ erasedBy: "o'; DROP TABLE x; --" })]);
		assert.ok(sql.includes("o''; DROP TABLE x; --"));
		assert.ok(!sql.includes("o'; DROP"));
	});
});

describe("the sources of the newest erasure list", () => {
	let dir: Awaited<ReturnType<typeof makeScratch>>;
	before(async () => {
		dir = await makeScratch("af-test-erase-sources-");
	});
	after(() => disposeScratch(dir));

	it("unites the lists of every finished manifest of the directory; a manifest without the field adds nothing", async () => {
		const one = entry(), two = entry({ targetTable: "chronicle_entries", reason: "personal_data" });
		await writeFile(join(dir.path, MANIFEST("20300101T000000Z")), JSON.stringify({ eraseList: [one] }));
		await writeFile(join(dir.path, MANIFEST("20300102T000000Z")), JSON.stringify({ eraseList: [one, two] }));
		await writeFile(join(dir.path, MANIFEST("20300103T000000Z").replace("0123abcd", "89abcdef")), JSON.stringify({ format: "an older backup without the field" }));
		await writeFile(join(dir.path, "notes.manifest.json"), "{ not a backup manifest, never read");
		const found = await collectErasures(join(dir.path, MANIFEST("20300101T000000Z")));
		assert.deepEqual(found.problems, []);
		assert.deepEqual(found.entries.map((item) => item.targetId).sort(), [one.targetId, two.targetId].sort());
	});

	it("a manifest whose list cannot be read is a problem, never an empty list", async () => {
		await writeFile(join(dir.path, MANIFEST("20300104T000000Z")), "{ broken");
		const found = await collectErasures(join(dir.path, MANIFEST("20300101T000000Z")));
		assert.match(found.problems.join("\n"), /erasure list of af-20300104T000000Z.*cannot be read/);
	});

	it("a live project that is not there stops the restore when it was required and is only a note when it was not", async () => {
		const project = `af-test-absent-${randomUUID().slice(0, 8)}`;
		const required = await collectErasures(join(dir.path, MANIFEST("20300101T000000Z")), { project, required: true });
		assert.match(required.problems.join("\n"), /erasure list of the live database cannot be read/);
		const optional = await collectErasures(join(dir.path, MANIFEST("20300101T000000Z")), { project, required: false });
		assert.ok(!optional.problems.some((problem) => problem.includes("live database")));
		assert.match(optional.notes.join("\n"), /erasure list of the live database .* was not read/);
	});
});
