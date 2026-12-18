// One definition of "a run has ended" (db/run-statuses.ts): the occupying list is its complement, `unclear` is not an end, RecordRun and the capacity
// code use it, and every trigger of migration 0030 that decides a run end names the same list in SQL.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { OCCUPYING_RUN_STATUSES as FROM_REPO } from "../db/repo/capacity-claims.ts";
import { ENDED_RUN_STATUSES, OCCUPYING_RUN_STATUSES, RUN_STATUSES } from "../db/run-statuses.ts";

test("the occupying statuses are every status that is not an end, and unclear is one of them", () => {
	assert.deepEqual([...ENDED_RUN_STATUSES].sort(), ["cancelled", "died", "failed", "finished"]);
	assert.deepEqual([...OCCUPYING_RUN_STATUSES, ...ENDED_RUN_STATUSES].sort(), [...RUN_STATUSES].sort());
	assert.ok((OCCUPYING_RUN_STATUSES as readonly string[]).includes("unclear"));
	assert.equal(FROM_REPO, OCCUPYING_RUN_STATUSES);
});

test("the triggers of migration 0030 name the end list of the code, and no occupying list of their own", async () => {
	const sql = await readFile(new URL("../db/migrations/0030_run_end_definition_review_evidence.sql", import.meta.url), "utf8");
	const lists = [...sql.matchAll(/(?:NOT )?IN \(('[a-z']+(?:,'[a-z]+')*)\)/g)].map((m) => (m[1] as string).replaceAll("'", "").split(",").sort().join(","));
	const ended = [...ENDED_RUN_STATUSES].sort().join(",");
	const runLists = lists.filter((list) => list.includes("finished"));
	assert.ok(runLists.length >= 4, "the end claim (update, insert) and the wake name the list");
	for (const list of runLists) assert.equal(list, ended);
});
