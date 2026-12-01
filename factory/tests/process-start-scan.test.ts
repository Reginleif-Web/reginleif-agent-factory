// Every process this package starts goes through process-hygiene/hidden-process.ts, which always hides the window and records
// the process in the run's ledger. A direct use of child_process (or Bun.spawn) fails here, naming file and line.
// Why it matters: a console program started by a process without a console and without CREATE_NO_WINDOW opens a visible
// console window; a few hours of test runs opened about 520 of them on the owner's machine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { describeViolations, scanSource, scanTree } from "./process-scan.ts";

const FACTORY_ROOT = fileURLToPath(new URL("..", import.meta.url));
const HELPER = "process-hygiene/hidden-process.ts";
// Files whose literals are source text that a scanner reads and nothing runs: this test's own fixtures, and the creation
// guard's fixtures (docker command lines written as text to check that the guard recognises them).
const TEXT_ONLY = new Set(["tests/process-start-scan.test.ts", "tests/owned-creation-guard.test.ts"]);

describe("the scan", () => {
	const scan = (text: string, options = {}) => scanSource("fixture.ts", text, options).map((violation) => violation.reason);

	it("flags each way of starting a process around the helper", () => {
		assert.equal(scan('import { spawn } from "node:child_process";').length, 1);
		assert.equal(scan('import { execFile as run, type ChildProcess } from "child_process";').length, 1);
		assert.equal(scan('import * as cp from "node:child_process";').length, 1);
		assert.equal(scan('import cp from "node:child_process/promises";').length, 1);
		assert.equal(scan('import "node:child_process";').length, 1);
		assert.equal(scan('const { spawn } = require("node:child_process");').length, 1);
		assert.equal(scan('const cp = await import("node:child_process");').length, 1);
		assert.equal(scan('export { spawn } from "node:child_process";').length, 1);
		assert.equal(scan('const child = Bun.spawn(["x"]);').length, 1);
		assert.equal(scan('import { spawnSync } from "bun";').length, 1);
	});

	it("lets type imports, the helper and the helper's own file through", () => {
		assert.deepEqual(scan('import type { ChildProcess } from "node:child_process";'), []);
		assert.deepEqual(scan('import { type ChildProcess } from "node:child_process";'), []);
		assert.deepEqual(scan('import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";'), []);
		assert.deepEqual(scan('import { spawn } from "node:child_process";', { isHelper: true }), []);
	});

	it("holds a program text that is written out and run to the same rule", () => {
		const bare = 'writeFileSync(p, ["import { spawn } from \\"node:child_process\\";", "spawn(process.execPath, [], { stdio: \\"ignore\\" });"].join("\\n"));';
		assert.equal(scan(bare).length, 1);
		const hidden = 'writeFileSync(p, ["const { spawn } = require(\\"node:child_process\\");", "spawn(process.execPath, [], { stdio: \\"ignore\\", windowsHide: true });"].join("\\n"));';
		assert.equal(scan(hidden).filter((reason) => reason.includes("generated")).length, 0);
	});

	it("wants an explicit window choice at every spawnDetached call when asked", () => {
		const options = { requireDetachedWindowChoice: true };
		assert.equal(scan("await runtime.process.spawnDetached(command, 1, 2, path);", options).length, 1);
		assert.equal(scan("await runtime.process.spawnDetached(command, 1, 2, path, { windowsHide: true });", options).length, 0);
		assert.equal(scan("await runtime.process.spawnDetached(command, 1, 2, path, { windowsHide: false });", options).length, 0);
		assert.equal(scan("spawnDetached(command, 1, 2, path, language, options);", options).length, 0);
		assert.equal(scan("spawnDetached(command, 1, 2, path, language, { environment });", options).length, 1);
	});
});

describe("process starts in factory/", () => {
	it("all go through the hidden-process helper", () => {
		const violations = scanTree(FACTORY_ROOT, (path) => ({ isHelper: path === HELPER, textOnly: TEXT_ONLY.has(path) }));
		assert.equal(violations.length, 0, `process starts that bypass hidden-process.ts:\n${describeViolations(violations)}`);
	});

	it("the compiled Windows launcher creates its process without a console window", () => {
		const source = readFileSync(new URL("../runner/unit-launcher.cs", import.meta.url), "utf8");
		assert.match(source, /CreateProcess\([^;]*CREATE_NO_WINDOW/u);
	});
});
