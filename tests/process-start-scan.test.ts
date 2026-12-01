// Every process Rig and its tests start goes through src/hidden-process.ts, which always hides the window and records the
// process in the run's ledger. A direct use of child_process or Bun.spawn fails here, naming file and line.
// Why it matters: a console program started by a process without a console and without CREATE_NO_WINDOW opens a visible
// console window; a few hours of test runs opened about 520 of them on the owner's machine.
// Also checks that the two copies of the shared files (this package's and factory/'s) have not drifted apart.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describeViolations, scanTree } from "./helpers/process-scan.js";

const REPOSITORY_ROOT = join(import.meta.dir, "..");
const HELPER = "src/hidden-process.ts";
// Files whose literals are source text that a scanner reads and nothing runs.
const TEXT_ONLY = new Set(["tests/process-start-scan.test.ts", "tests/session-ports-guard.test.ts"]);
const SCANNED_FOLDERS = ["src", "tests", "plugins", "features", "scripts"];

const scanFolder = (folder: string) => scanTree(join(REPOSITORY_ROOT, folder), (path) => {
	const repositoryPath = `${folder}/${path}`;
	return { isHelper: repositoryPath === HELPER, textOnly: TEXT_ONLY.has(repositoryPath), requireDetachedWindowChoice: folder === "src" };
}).map((violation) => ({ ...violation, file: `${folder}/${violation.file}` }));

describe("process starts in Rig", () => {
	test("all go through the hidden-process helper, and spawnDetached callers choose their window", () => {
		const violations = SCANNED_FOLDERS.flatMap(scanFolder);
		expect(describeViolations(violations)).toBe("");
	});

	test("the helper and the scan are byte-identical to the copies in factory/", () => {
		// The one allowed difference: Rig reaches the TypeScript parser as "typescript-api" (its "typescript" is the native compiler without a JS API).
		const read = (path: string): string => readFileSync(join(REPOSITORY_ROOT, path), "utf8").replace('import * as ts from "typescript-api";', 'import ts from "typescript";');
		const same = (rig: string, factory: string): boolean => read(rig) === read(factory);
		expect(same("src/hidden-process.ts", "factory/process-hygiene/hidden-process.ts")).toBe(true);
		expect(same("tests/helpers/process-scan.ts", "factory/tests/process-scan.ts")).toBe(true);
	});
});
