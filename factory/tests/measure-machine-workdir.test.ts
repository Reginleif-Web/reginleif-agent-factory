// The machine measurement world keeps its worktrees beside the results, never under a system temp root: the worker refuses such a
// worktrees root (worker/git/system-temp.ts), which stopped the first act.* run of 13 Dec at the machine phase.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { machineWorkDirOf } from "../measure/machine-world.ts";
import { SystemTempRootError, assertNotUnderSystemTemp } from "../worker/git/system-temp.ts";

test("the machine world's worktrees root, made under <out>/work, is accepted by the worker's temp-root check", () => {
	const out = resolve("measure-out-example");
	const worktrees = join(machineWorkDirOf(out), "af-measure-abc", "worktrees");
	assert.equal(machineWorkDirOf(out), join(out, "work"));
	assert.doesNotThrow(() => assertNotUnderSystemTemp(worktrees, "the worktrees root", [tmpdir()]));
});

test("the same folder made under the temp folder is refused (the old default of the harness)", () => {
	assert.throws(() => assertNotUnderSystemTemp(join(tmpdir(), "af-measure-abc", "worktrees"), "the worktrees root", [tmpdir()]), SystemTempRootError);
});
