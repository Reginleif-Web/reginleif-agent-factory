import assert from "node:assert/strict";
import { spawnSyncHidden as spawnSync } from "../process-hygiene/hidden-process.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { exactOnlyBecause, grantCovers, readShell, resolveScope, type PathBound } from "../rights/grant-scope.ts";
import type { Right } from "../rights/check.ts";

// "A secret inside the worktree is never covered by a wide grant" (governance.md "The width of a grant"), for the programs and tools that SEARCH
// below a folder. They read every file below it, and an include glob of rg's own (`-g .env`) or the `--hidden` of Claude Code's Grep tool
// switches the hidden-file filter off, so such a search is wide only when every operand is provably one file; with no operand, a folder, or
// anything the code cannot stat it is exact-only. The worktree below is real, and the premise is checked with a real `rg`.
const call = (tool: string, input: Record<string, unknown>): Right => ({ action: "tool", target: tool, conditions: { tool_input: input } });
const bash = (command: string): Right => call("Bash", { command });
const ps = (command: string): Right => call("PowerShell", { command });

// A private scratch directory, removed by identity entry by entry (tests/scratch.ts); nothing here deletes by path.
const scratch = await makeScratch("search-secrets-");
const base = scratch.path;
after(async () => { await disposeScratch(scratch); });
const worktree = path.join(base, "wt");
const write = (relative: string, text: string): void => {
	fs.mkdirSync(path.dirname(path.join(worktree, relative)), { recursive: true });
	fs.writeFileSync(path.join(worktree, relative), text);
};
// The canaries are built here so that no credential shape is written out in the source.
const CANARY = "canary";
write(".env", `API_KEY=${CANARY}-env\n`);
write("credentials.json", `{"token":"${CANARY}-credentials"}\n`);
write("src/a.ts", `export const note = "${CANARY}-source";\n`);
write("src/.env", `API_KEY=${CANARY}-nested\n`);
write("docs/b.md", `${CANARY}-docs\n`);
write("one/.env", `API_KEY=${CANARY}-one\n`);
write("two/.env", `API_KEY=${CANARY}-two\n`);
const bound: PathBound = { worktree };
const wide = async (right: Right): Promise<boolean> => await exactOnlyBecause(right, bound) === undefined;

// A real rg: from PATH, or from RG_BIN. Without one the cases that run it are skipped (and say so); the rest of the file needs none.
const rgPath = ((): string | null => {
	for (const candidate of [process.env.RG_BIN, "rg"]) {
		if (!candidate) continue;
		const probe = spawnSync(candidate, ["--version"], { windowsHide: true, encoding: "utf8" });
		if (probe.status === 0) return candidate;
	}
	return null;
})();
const skipNoRg = rgPath === null ? "rg is not installed (set RG_BIN or put rg on PATH)" : false;
const runRg = (line: string): string => {
	const read = readShell(line, "Bash");
	assert.ok(read.ok, line);
	const result = spawnSync(rgPath!, read.args.map(word => word.text), { cwd: worktree, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); // no stdin: with a pipe, rg with no path would search the pipe
	return result.stdout;
};

// What a model can write to make rg read a secret: each of these prints a canary of `.env` (or another secret name) with a real rg, and none may be wide.
const LEAKS = ["rg -g .env -e .", "rg -g .env -e . .", "rg --glob=.env -e . src", "rg --iglob '.ENV' -e .", "rg -g '*' canary", "rg -g '*' canary one", "rg -g '*' canary .", "rg -g credentials.json canary"];
// Folder searches without a glob: they skip hidden files, but not `credentials.json`, and a folder is a folder.
const FOLDER_SEARCHES = ["rg canary", "rg -n canary .", "rg canary src", "rg canary docs", "rg -i canary one two", "rg -n -e canary", "rg -l canary", "rg --count canary src"];

describe("rg: a search below a folder is exact-only, whatever glob it carries", () => {
	for (const line of LEAKS) {
		it(`${line} is exact-only`, async () => {
			assert.ok(await exactOnlyBecause(bash(line), bound), line);
			assert.ok(await exactOnlyBecause(ps(line), bound), `PowerShell ${line}`);
			assert.deepEqual((await resolveScope(bash(line), "command", bound)).scope, "exact");
			assert.deepEqual((await resolveScope(bash(line), "tool", bound)).scope, "exact");
		});
		it(`${line}: the premise, with a real rg`, { skip: skipNoRg }, async () => {
			assert.match(runRg(line), /canary-(?:env|nested|one|two|credentials)/u, `${line} prints a secret`);
		});
	}
	for (const line of FOLDER_SEARCHES) it(`${line} is exact-only`, async () => {
		assert.ok(await exactOnlyBecause(bash(line), bound), line);
		assert.ok(await exactOnlyBecause(bash(line), {}), `${line}, no worktree known`);
	});
	it("a folder search with a secret reachable is never covered by a wide grant of an ordinary rg call", async () => {
		const held = { right: bash("rg -n canary src/a.ts"), scope: "command", scopeKey: "rg" };
		assert.ok(await wide(bash("rg -n canary src/a.ts")), "the ordinary call is wide");
		assert.equal(await grantCovers(held, bash("rg -n canary src/a.ts docs/b.md"), bound), true);
		for (const line of [...LEAKS, ...FOLDER_SEARCHES]) assert.equal(await grantCovers(held, bash(line), bound), false, line);
		const tool = { right: bash("ls src"), scope: "tool", scopeKey: "Bash" };
		for (const line of [...LEAKS, ...FOLDER_SEARCHES]) assert.equal(await grantCovers(tool, bash(line), bound), false, `tool width: ${line}`);
	});
	it("rg over named, existing, non-secret files is still wide, and so is a listing of names", async () => {
		const safe = ["rg canary src/a.ts", "rg -n -i canary src/a.ts docs/b.md", "rg -g '*.ts' canary src/a.ts", "rg -e canary -e other src/a.ts", "rg --files src", "rg --files -g '*.ts' .", "rg --files", "rg --type-list"];
		for (const line of safe) assert.equal(await exactOnlyBecause(bash(line), bound), undefined, line);
		assert.deepEqual(await resolveScope(bash("rg -n canary src/a.ts"), "command", bound), { scope: "command", key: "rg" });
	});
	it("rg over named files does not print a secret, with a real rg", { skip: skipNoRg }, async () => {
		for (const line of ["rg canary src/a.ts", "rg -g '*' canary src/a.ts docs/b.md", "rg --files src"]) {
			const out = runRg(line);
			assert.doesNotMatch(out, /canary-(?:env|nested|one|two|credentials)/u, line);
		}
	});
	it("a file that is not there, a folder, a link to a folder or a name the code cannot stat is not a provable file", async () => {
		assert.ok(await exactOnlyBecause(bash("rg canary missing.ts"), bound), "not there");
		assert.ok(await exactOnlyBecause(bash("rg canary src"), bound), "a folder");
		assert.ok(await exactOnlyBecause(bash("rg canary src/a.ts"), { worktree: path.join(base, "nowhere") }), "a worktree that is not on this machine");
		assert.ok(await exactOnlyBecause(bash("rg canary src/a.ts"), {}), "no worktree known");
	});
	it("rg keeps its other bars: a secret operand, a path out of the worktree, an unlisted flag", async () => {
		for (const line of ["rg canary .env", "rg canary src/.env", "rg canary ../x", "rg --hidden canary src/a.ts", "rg -uu canary src/a.ts", "rg --pre sh canary src/a.ts"]) assert.ok(await exactOnlyBecause(bash(line), bound), line);
	});
});

describe("diff: two folders are compared file by file, hidden files included", () => {
	it("diff of two folders is exact-only, of two files is wide", async () => {
		for (const line of ["diff one two", "diff -u one two", "diff src docs", "diff one/ two/", "diff src/a.ts two"]) assert.ok(await exactOnlyBecause(bash(line), bound), line);
		for (const line of ["diff src/a.ts docs/b.md", "diff -u src/a.ts docs/b.md"]) assert.equal(await exactOnlyBecause(bash(line), bound), undefined, line);
	});
	it("diff of two same-named files below two folders prints a secret (the premise)", { skip: process.platform === "win32" && spawnSync("diff", ["--version"], { windowsHide: true }).status !== 0 ? "no diff" : false }, async () => {
		const result = spawnSync("diff", ["one", "two"], { cwd: worktree, windowsHide: true, encoding: "utf8" });
		assert.match(result.stdout, /canary-one/u);
	});
});

describe("Grep tool: it runs rg with --hidden, so it is wide only for one provable file", () => {
	const leaks: ReadonlyArray<Record<string, unknown>> = [
		{ pattern: "KEY=", output_mode: "content" }, { pattern: "x" }, { pattern: "x", glob: "*" }, { pattern: "x", glob: "*.ts" }, { pattern: "x", path: "." }, { pattern: "x", path: "src" },
		{ pattern: "x", path: "src", glob: "*.ts", "-n": true }, { pattern: "x", path: worktree }, { pattern: "x", path: "one" }, { pattern: "x", path: "missing.ts" }, { pattern: "x", path: 7 },
	];
	for (const input of leaks) it(`Grep ${JSON.stringify(input).replaceAll(worktree.replaceAll("\\", "\\\\"), "<worktree>")} is exact-only`, async () => {
		assert.ok(await exactOnlyBecause(call("Grep", input), bound));
		assert.equal((await resolveScope(call("Grep", input), "tool", bound)).scope, "exact");
	});
	it("a tool-width Grep grant never covers a search with no path", async () => {
		const grant = { right: call("Grep", { pattern: "todo", path: "src/a.ts" }), scope: "tool", scopeKey: "Grep" };
		assert.equal(await grantCovers(grant, call("Grep", { pattern: "KEY=", output_mode: "content" }), bound), false);
		assert.equal(await grantCovers(grant, call("Grep", { pattern: "KEY=", path: "." }), bound), false);
		assert.equal(await grantCovers(grant, call("Grep", { pattern: "x", path: "docs/b.md" }), bound), true);
	});
	it("one existing file inside the worktree is wide, by a relative or an absolute path", async () => {
		assert.deepEqual(await resolveScope(call("Grep", { pattern: "x", path: "src/a.ts" }), "tool", bound), { scope: "tool", key: "Grep" });
		assert.ok(await wide(call("Grep", { pattern: "x", path: path.join(worktree, "src", "a.ts"), "-n": true, glob: "*.ts" })));
	});
	it("a secret file or a path out of the worktree stays exact", async () => {
		for (const file of [".env", "src/.env", "credentials.json", "../x", path.join(base, "other.ts")]) assert.ok(await exactOnlyBecause(call("Grep", { pattern: "x", path: file }), bound), file);
	});
});

describe("the tools and programs checked for the same hole, and why each is as it is", () => {
	it("names-only calls stay wide: Glob, LS, ls, find, Get-ChildItem, git ls-files", async () => {
		for (const right of [call("Glob", { pattern: "**/*.ts" }), call("Glob", { pattern: "src/*.ts", path: "src" }), call("LS", { path: "src" }), bash("ls -la src"), bash("find src -name '*.ts'"), ps("Get-ChildItem -Recurse src"), bash("git ls-files")]) {
			assert.equal(await exactOnlyBecause(right, bound), undefined, JSON.stringify(right.conditions));
		}
	});
	it("the programs that read content take files only: cat, head, tail, wc, grep without -r, Get-Content, Select-String", async () => {
		// With a folder operand and no recursion flag these programs fail ("Is a directory", "Access denied": checked on this machine) and read nothing below it;
		// the recursion flags are not on the allowlist, so they are exact-only.
		for (const line of ["grep -r canary .", "grep -R canary src", "grep -d recurse canary src", "grep --recursive canary src", "grep --directories=recurse canary src"]) assert.ok(await exactOnlyBecause(bash(line), bound), line);
		for (const line of ["grep canary src", "cat src", "head -n 3 src", "wc -l src"]) assert.equal(await exactOnlyBecause(bash(line), bound), undefined, line);
		for (const line of ["Select-String -Pattern canary -Path src", "gc src", "Get-Content -Path src"]) assert.equal(await exactOnlyBecause(ps(line), bound), undefined, line);
	});
});
