// The shared system-temp check (worker/git/system-temp.ts): a work root or worktree under a system temp root is refused with an
// error naming both paths; a normal root passes; the worker start and PrepareWorkspace use it. No agent runs here, so the
// scratch folders are under os.tmpdir() and the roots to refuse are passed in explicitly.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createGitOps } from "../worker/git-ops.ts";
import { assertNotUnderSystemTemp, SystemTempRootError, systemTempRoots } from "../worker/git/system-temp.ts";
import { makeScratch } from "./scratch.ts";
import { makeWorld } from "./worker-helpers.ts";

test("systemTempRoots lists TEMP, TMP, TMPDIR, LOCALAPPDATA\\Temp and the OS temp directory", () => {
	const roots = systemTempRoots({ TEMP: "/a/t1", TMP: "/a/t2", TMPDIR: "/a/t3", LOCALAPPDATA: "/a/local" }).map((root) => root.replaceAll("\\", "/"));
	for (const wanted of ["/a/t1", "/a/t2", "/a/t3"]) assert.ok(roots.some((root) => root.endsWith(wanted)), wanted);
	assert.ok(roots.some((root) => root.endsWith("/a/local/Temp")));
	assert.ok(roots.includes(tmpdir().replaceAll("\\", "/")));
});

test("refuses a path under each temp root, naming both paths, and accepts a normal root", async (t) => {
	const scratch = await makeScratch("systemp-");
	t.after(async () => {
		await scratch.adoptChildren();
		assert.deepEqual(await scratch.remove(), []);
	});
	const rootA = join(scratch.path, "tempA");
	const rootB = join(scratch.path, "tempB");
	const normal = join(scratch.path, "normal");
	for (const dir of [rootA, rootB, normal]) mkdirSync(dir);
	const roots = [rootA, rootB];
	for (const root of roots) {
		const inside = join(root, "worktrees", "x");
		assert.throws(() => assertNotUnderSystemTemp(inside, "the worktree", roots), (error: unknown) => {
			assert.ok(error instanceof SystemTempRootError);
			assert.ok(error.message.includes(inside) && error.message.includes(root), error.message);
			return true;
		});
		assert.throws(() => assertNotUnderSystemTemp(root, "the root", roots), SystemTempRootError);
	}
	assert.doesNotThrow(() => assertNotUnderSystemTemp(join(normal, "worktrees"), "the worktree", roots));
	// A sibling that merely shares the name prefix is not under the root.
	assert.doesNotThrow(() => assertNotUnderSystemTemp(`${rootA}-other`, "the worktree", roots));
	// Dot segments are resolved first.
	assert.throws(() => assertNotUnderSystemTemp(join(normal, "..", "tempA", "w"), "the worktree", roots), SystemTempRootError);
	// Case folding on Windows.
	if (process.platform === "win32") {
		assert.throws(() => assertNotUnderSystemTemp(join(rootA, "w").toUpperCase(), "the worktree", roots), SystemTempRootError);
		assert.throws(() => assertNotUnderSystemTemp(join(rootA, "w").toLowerCase(), "the worktree", roots), SystemTempRootError);
	}
	// A link into a temp root is judged by where it leads.
	try {
		symlinkSync(rootA, join(normal, "link"), "junction");
		assert.throws(() => assertNotUnderSystemTemp(join(normal, "link", "w"), "the worktree", roots), SystemTempRootError);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
	}
});

test("the real temp roots of this process refuse os.tmpdir() and its 8.3 short form, not a normal folder", () => {
	assert.throws(() => assertNotUnderSystemTemp(join(tmpdir(), "wt", "x"), "the worktree"), SystemTempRootError);
	const short = tmpdir().replace(/^([A-Za-z]:\\Users\\)([^\\]{9,})/u, (_all, head: string, name: string) => `${head}${name.slice(0, 6).toUpperCase()}~1`);
	if (short !== tmpdir()) assert.throws(() => assertNotUnderSystemTemp(join(short, "wt"), "the worktree"), SystemTempRootError);
	assert.doesNotThrow(() => assertNotUnderSystemTemp(join(process.cwd(), "wt"), "the worktree"));
});

test("PrepareWorkspace's git ops refuse a worktree under a temp root before any Git call", async (t) => {
	const scratch = await makeScratch("systemp-ops-");
	t.after(async () => {
		await scratch.adoptChildren();
		assert.deepEqual(await scratch.remove(), []);
	});
	const ops = createGitOps({ repositories: [{ url: "u", path: join(scratch.path, "repo"), remotes: {}, defaultTarget: "origin" }], worktreesRoot: join(scratch.path, "wt"), sealRoot: join(scratch.path, "seal"), credentials: { read: async () => null } as never, tempRoots: [scratch.path] });
	await assert.rejects(ops.prepare("u", { key: "exec-1", branch: "task/x", baseRef: "main" }), SystemTempRootError);
});

test("the worker start refuses a worktrees root under a temp root, and accepts one outside", async (t) => {
	const world = await makeWorld(t);
	assert.throws(() => world.machine({ tempRoots: [world.root.path] }), SystemTempRootError);
	assert.doesNotThrow(() => world.machine({ tempRoots: [join(world.root.path, "elsewhere")] }));
});
