// The patch registry (workflows/patch-gate.ts `PATCHES`) is the one audit target of every patch id: each id a workflow gates on (a `*_PATCH` constant or a
// literal given to `patchGate.isNew` / `patchGate.deprecate`) is listed, and a listed id that no workflow uses any more is removed from the list.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PATCHES } from "../workflows/patch-gate.ts";

const WORKFLOWS = new URL("../workflows/", import.meta.url);

test("every patch id used in factory/workflows is listed in PATCHES, and every listed id is used", async () => {
	const used = new Set<string>();
	for (const name of (await readdir(WORKFLOWS)).filter((file) => file.endsWith(".ts") && file !== "patch-gate.ts")) {
		const source = await readFile(new URL(name, WORKFLOWS), "utf8");
		for (const match of source.matchAll(/\b[A-Z][A-Z0-9_]*_PATCH\s*=\s*"([^"]+)"/g)) used.add(match[1] as string);
		for (const match of source.matchAll(/patchGate\.(?:isNew|deprecate)\(\s*"([^"]+)"/g)) used.add(match[1] as string);
	}
	assert.ok(used.size >= 10, `the scan found only ${used.size} ids`);
	const listed = new Set<string>(PATCHES);
	assert.deepEqual([...used].filter((id) => !listed.has(id)).sort(), [], "used but not in PATCHES");
	assert.deepEqual([...listed].filter((id) => !used.has(id)).sort(), [], "in PATCHES but used nowhere");
});
