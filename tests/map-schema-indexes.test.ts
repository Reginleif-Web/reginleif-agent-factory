import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { schemaStatements } from "../src/map/schema.js";

// Deleting a file's symbols and edges (every re-parse does it) makes SQLite check each foreign key that points at the deleted rows;
// a referencing column with no index is a full scan of its table per deleted row. Measured on a map of 257,000 edges: one file's
// delete took 500 ms (a query after three edits took 1.4 s) and 2 ms with the indexes.
describe("map schema: foreign keys are indexed", () => {
	const plan = (db: Database, sql: string): string[] => (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);

	test("deleting symbols and files scans no table", () => {
		const db = new Database(":memory:");
		db.run("PRAGMA foreign_keys = ON");
		for (const statement of schemaStatements()) db.run(statement);
		for (const sql of ["DELETE FROM symbols WHERE file_id = 1", "DELETE FROM files WHERE id = 1", "DELETE FROM edges WHERE file_id = 1"]) {
			const scans = plan(db, sql).filter((detail) => detail.startsWith("SCAN") && !detail.includes("USING"));
			expect({ sql, scans }).toEqual({ sql, scans: [] });
		}
		db.close();
	});
});
