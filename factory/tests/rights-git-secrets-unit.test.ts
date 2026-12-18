import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { exactOnlyBecause, grantCovers, resolveScope, type PathBound } from "../rights/grant-scope.ts";
import type { Right } from "../rights/check.ts";
import { makeGitFixture, type GitFixture } from "./git-fixture.ts";

// "A secret inside the worktree is never covered by a wide grant" (governance.md "The width of a grant"), for the git subcommands that print
// the CONTENT of tracked files and of history. A content-reading call is wide only when git itself says, names only, that the call cannot
// print a file with a secret name: the paths a diff-family call can print, the files `git grep` can search, an object operand that is not a
// commit or a tree. Names and metadata calls stay wide. The repositories below are real (hidden git, a scratch directory removed by identity);
// the secret is a canary built here, and the premise (the call really prints it) is checked with the same real git.
const call = (tool: string, input: Record<string, unknown>): Right => ({ action: "tool", target: tool, conditions: { tool_input: input } });
const bash = (command: string): Right => call("Bash", { command });
const ps = (command: string): Right => call("PowerShell", { command });
const CANARY = "canary";
const LINES = [`API_KEY=${CANARY}-env`, `OTHER=${CANARY}-more`, `THIRD=${CANARY}-third`].join("\n") + "\n";

let tracked: GitFixture, clean: GitFixture, deleted: GitFixture, dirty: GitFixture, renamed: GitFixture, widened: GitFixture;
let boundTracked: PathBound, boundClean: PathBound, boundDeleted: PathBound, boundDirty: PathBound, boundRenamed: PathBound, boundWidened: PathBound;

before(async () => {
	// tracked: the base, a change to src/a.ts, then the commit that adds `.env`; docs/b.md is modified and not committed.
	tracked = await makeGitFixture("af-git-tracked-");
	tracked.put("src/a.ts", "export const a = 1;\n");
	tracked.put("docs/b.md", "one\n");
	tracked.commit("base");
	tracked.put("src/a.ts", "export const a = 2;\n");
	tracked.commit("touch a");
	tracked.put(".env", LINES);
	tracked.commit("add env");
	tracked.put("docs/b.md", "one\ntwo\n");
	boundTracked = { worktree: tracked.root };

	// clean: the same history without a secret.
	clean = await makeGitFixture("af-git-clean-");
	clean.put("src/a.ts", "export const a = 1;\n");
	clean.put("docs/b.md", "one\n");
	clean.commit("base");
	clean.put("src/a.ts", "export const a = 2;\n");
	clean.commit("touch a");
	clean.put("src/c.ts", "export const c = 3;\n");
	clean.commit("add c");
	clean.put("docs/b.md", "one\ntwo\n");
	boundClean = { worktree: clean.root };

	// deleted: a secret that is in history only: committed, then removed from the tree.
	deleted = await makeGitFixture("af-git-deleted-");
	deleted.put(".env", LINES);
	deleted.put("src/a.ts", "export const a = 1;\n");
	deleted.commit("base with env");
	deleted.drop(".env");
	deleted.commit("remove env");
	deleted.put("src/a.ts", "export const a = 2;\n");
	boundDeleted = { worktree: deleted.root };

	// dirty: a tracked secret changed in the working tree; docs/b.md is not.
	dirty = await makeGitFixture("af-git-dirty-");
	dirty.put(".env", LINES);
	dirty.put("src/a.ts", "export const a = 1;\n");
	dirty.put("docs/b.md", "one\n");
	dirty.commit("base");
	dirty.put(".env", `${LINES}FOURTH=${CANARY}-fourth\n`);
	boundDirty = { worktree: dirty.root };

	// renamed: a secret renamed to an ordinary name with one line added; git folds it into a rename and diffs the two.
	renamed = await makeGitFixture("af-git-renamed-");
	renamed.put(".env", LINES);
	renamed.put("src/a.ts", "export const a = 1;\n");
	renamed.commit("base");
	renamed.move(".env", "notes.txt");
	renamed.put("notes.txt", `${LINES}extra line\n`);
	renamed.commit("rename");
	boundRenamed = { worktree: renamed.root };

	// widened: README.md changes in the same commit that adds `.env` (a pathspec on README.md does not say that `.env` is not printed with
	// --full-diff), and a later commit adds copy.txt, a copy of `.env` that is itself left unchanged (a repeated -C prints `.env` as its source).
	const shared = Array.from({ length: 20 }, (_, index) => `SHARED_SETTING_NUMBER_${index}=ordinary-value`).join("\n") + "\n";
	widened = await makeGitFixture("af-git-widened-");
	widened.put("README.md", "one\n");
	widened.put("src/a.ts", "export const a = 1;\n");
	widened.commit("base");
	widened.put("README.md", "one\ntwo\n");
	widened.put(".env", `${shared}API_KEY=${CANARY}-widened\n`);
	widened.commit("readme and env");
	widened.put("copy.txt", `${shared}a public note\n`);
	widened.commit("copy of env");
	boundWidened = { worktree: widened.root };
});
after(async () => {
	await Promise.all([tracked, clean, deleted, dirty, renamed, widened].map(fixture => fixture?.dispose()));
});

const why = (right: Right, bound: PathBound): Promise<string | undefined> => exactOnlyBecause(right, bound);
const wide = async (line: string, bound: PathBound, tool: "Bash" | "PowerShell" = "Bash"): Promise<boolean> => await why(tool === "Bash" ? bash(line) : ps(line), bound) === undefined;
const eachWide = (lines: readonly string[], bound: () => PathBound): void => {
	for (const line of lines) it(`${line} may be wide`, async () => assert.equal(await why(bash(line), bound()), undefined, line));
};
const eachExact = (lines: readonly string[], bound: () => PathBound): void => {
	for (const line of lines) it(`${line} is exact-only`, async () => assert.ok(await why(bash(line), bound()), line));
};

describe("the premise: with real git these calls print the secret", () => {
	it("show, grep, log -p and diff print the tracked .env", async () => {
		assert.match(tracked.git("show", "HEAD:.env"), /canary-env/u);
		assert.match(tracked.git("show", "HEAD"), /canary-env/u);
		assert.match(tracked.git("grep", "API_KEY"), /canary-env/u);
		assert.match(tracked.git("log", "-p"), /canary-env/u);
		assert.match(tracked.git("diff", "HEAD~2"), /canary-env/u);
		assert.match(deleted.git("log", "-p"), /canary-env/u, "a secret removed from the tree is still in history");
		assert.match(deleted.git("grep", "API_KEY", "HEAD~1"), /canary-env/u);
		assert.match(dirty.git("diff"), /canary-fourth/u);
	});
	it("a blob named by its hash is printed whole, whatever the flags say", async () => {
		const blob = tracked.git("rev-parse", "HEAD:.env");
		assert.match(tracked.git("show", "--stat", blob), /canary-env/u);
		assert.match(tracked.git("cat-file", "-p", blob), /canary-env/u);
	});
	it("a rename that is folded shows the old file's lines", async () => {
		assert.match(renamed.git("diff", "HEAD~1", "HEAD"), /API_KEY=canary-env/u);
	});
});

describe("a repository with a tracked .env (the commit that adds it is HEAD)", () => {
	const bound = (): PathBound => boundTracked;
	const blobOf = (): string => tracked.git("rev-parse", "HEAD:.env");
	eachExact([
		"git show HEAD", "git show", "git show HEAD:.env", "git log -p", "git log -p --all", "git log -p HEAD~1..HEAD", "git log -p -n 1", "git log -p -- .", "git log -S API_KEY", "git log -G API_KEY",
		"git grep API_KEY", "git grep -n API_KEY HEAD", "git grep API_KEY -- .", "git grep API_KEY -- '*'", "git grep API_KEY -- ':!src'", "git diff HEAD~2", "git diff HEAD~1 HEAD",
		"git diff HEAD~2 -- '*'", "git diff HEAD~2 -- ':!docs'", "git diff-tree -p HEAD", "git diff-tree -r -p HEAD", "git status -v", "git status --verbose", "git blame .env", "git cat-file -p HEAD:.env",
		"git show HEAD~1:.env", "git log -p -- .env",
		// A log of one pathspec may follow the file under its earlier names (log.follow, whatever configuration the call's git reads): it is as wide as the whole walk.
		"git log -p -- src/a.ts", "git log -p -- docs",
	], bound);
	eachWide([
		"git show HEAD~1", "git show HEAD~1 --stat", "git show --stat HEAD", "git show --name-only HEAD", "git show HEAD:src/a.ts", "git show HEAD~2 HEAD~1", "git log -p -1 HEAD~1", "git log -p -n 1 HEAD~1",
		"git log -p HEAD~2..HEAD~1", "git log -p -- src docs", "git log -p -- src/a.ts docs/b.md", "git log -p -1 HEAD~1 -- src/a.ts", "git log -p --author=t -n 1 HEAD~1", "git grep API_KEY -- src docs", "git grep -e API_KEY -- src/a.ts",
		"git grep API_KEY HEAD~1", "git grep API_KEY HEAD~1 -- src", "git diff", "git diff --cached", "git diff -- docs", "git diff HEAD~2 HEAD~1", "git diff HEAD~2..HEAD~1 -- src", "git diff-tree -p HEAD~1",
		"git blame src/a.ts", "git cat-file -p HEAD~1", "git cat-file -p HEAD:src/a.ts", "git cat-file -t HEAD", "git cat-file -s HEAD:src/a.ts",
	], bound);
	eachWide([
		"git status", "git status --short -b", "git log --oneline", "git log --stat", "git log --name-only", "git log --name-status", "git ls-files", "git ls-tree -r HEAD", "git rev-parse HEAD",
		"git show-ref", "git describe --always", "git shortlog -sn HEAD", "git rev-list --count HEAD", "git merge-base HEAD HEAD~1", "git diff --stat", "git diff --name-only HEAD~2", "git diff --cached --name-status",
	], bound);
	it("an object named by its hash is exact: a blob, a tree, whatever the flags say", async () => {
		const blob = blobOf(), tree = tracked.git("rev-parse", "HEAD^{tree}"), other = tracked.git("rev-parse", "HEAD:src/a.ts");
		for (const line of [`git show ${blob}`, `git show --stat ${blob}`, `git show --name-only ${blob}`, `git show ${tree}`, `git cat-file -p ${blob}`, `git cat-file -p ${tree}`, `git cat-file blob ${other}`, `git diff ${blob} ${other}`, `git diff --patch ${other} ${blob}`, `git grep API_KEY ${blob}`]) {
			assert.ok(await why(bash(line), boundTracked), line);
		}
	});
	it("PowerShell reads the same", async () => {
		assert.equal(await wide("git show HEAD", boundTracked, "PowerShell"), false);
		assert.equal(await wide("git grep API_KEY", boundTracked, "PowerShell"), false);
		assert.equal(await wide("git show HEAD~1", boundTracked, "PowerShell"), true);
		assert.equal(await wide("git log --oneline", boundTracked, "PowerShell"), true);
	});
	it("the reason names the secret", async () => {
		assert.match(await why(bash("git show HEAD"), boundTracked) ?? "", /\.env/u);
		assert.match(await why(bash("git grep API_KEY"), boundTracked) ?? "", /\.env/u);
	});
});

describe("a repository without a secret: the calls keep their width", () => {
	const bound = (): PathBound => boundClean;
	eachWide([
		"git diff", "git diff --cached", "git diff HEAD~1", "git diff HEAD~2 HEAD", "git diff HEAD~2 -- src/a.ts", "git show", "git show HEAD", "git show HEAD~1 --stat", "git show HEAD~2 HEAD", "git log -p", "git log -p -3 --stat",
		"git log -S export", "git log -G export", "git log --oneline", "git grep export", "git grep -n export HEAD", "git grep -e export -- src", "git cat-file -p HEAD", "git cat-file -p HEAD~1",
		"git diff-tree -p HEAD", "git blame src/a.ts", "git status", "git log -p -- src/a.ts", "git log -p -n 1 -- docs",
	], bound);
	it("a call whose revision git does not know, or that fails, is exact", async () => {
		for (const line of ["git show nosuchrev", "git log -p nosuch..HEAD", "git diff nosuchrev", "git diff HEAD..--version", "git blame", "git diff HEAD~9"]) assert.ok(await why(bash(line), boundClean), line);
	});
	it("a pathspec with magic is exact even where nothing is secret: the code reads no form it does not know", async () => {
		for (const line of ["git diff -- ':!docs'", "git diff -- ':/src'", "git log -p -- ':!docs'", "git grep export -- ':!docs'", "git grep export -- ':/src'", "git show HEAD -- ':!docs'"]) assert.ok(await why(bash(line), boundClean), line);
	});
	it("a patch that follows a file under its earlier names is exact: the earlier name is not asked", async () => {
		assert.ok(await why(bash("git log -p --follow src/a.ts"), boundClean));
		assert.equal(await wide("git log --oneline --follow src/a.ts", boundClean), true, "without a patch it prints names only");
	});
	it("status -v prints the staged diff, so it is exact even here", async () => assert.ok(await why(bash("git status -v"), boundClean)));
});

describe("a secret that is in history only", () => {
	const bound = (): PathBound => boundDeleted;
	eachExact(["git log -p", "git log -p --all", "git show HEAD", "git show HEAD~1", "git grep API_KEY HEAD~1", "git diff HEAD~1", "git diff HEAD~1 HEAD", "git diff-tree -p HEAD", "git log -p -- .", "git log -p -- src/a.ts"], bound);
	eachWide(["git log -p -- src/a.ts docs", "git grep a", "git grep a -- src", "git diff", "git diff -- src", "git log --oneline", "git log --stat -1"], bound);
});

describe("a tracked secret that is changed in the working tree", () => {
	const bound = (): PathBound => boundDirty;
	eachExact(["git diff", "git diff HEAD", "git diff -- .", "git diff -- '*'", "git diff -- ':!src'", "git grep API_KEY", "git show HEAD", "git log -p"], bound);
	eachWide(["git diff -- '*.md'", "git diff -- docs", "git diff -- src docs", "git diff --stat", "git diff --name-only", "git diff --cached", "git status", "git grep a -- src", "git show HEAD:src/a.ts"], bound);
});

describe("a rename is not folded: the old name is a secret", () => {
	const bound = (): PathBound => boundRenamed;
	// `git log -p -- notes.txt` follows the file to `.env` when log.follow is set (the replay of a log of one pathspec lists the whole walk).
	eachExact(["git diff HEAD~1 HEAD", "git show HEAD", "git log -p", "git log -p -M HEAD~1..HEAD", "git diff -M HEAD~1 HEAD", "git log -p -- notes.txt"], bound);
	eachWide(["git log -p -- notes.txt src", "git log --stat", "git diff HEAD~1 HEAD --stat", "git log --name-status -M"], bound);
});

describe("a flag that widens what git prints is not format-only (--full-diff, copy detection)", () => {
	const bound = (): PathBound => boundWidened;
	it("the premise: with real git these calls print `.env` although their pathspec or their plain form names another file", () => {
		assert.doesNotMatch(widened.git("log", "-p", "--", "README.md"), /canary/u, "the plain call does not");
		assert.doesNotMatch(widened.git("diff", "HEAD~1", "HEAD"), /canary/u, "the plain call does not");
		for (const args of [["log", "-p", "--full-diff", "--", "README.md"], ["show", "--full-diff", "HEAD~1", "--", "README.md"], ["diff", "--full-diff", "HEAD~2", "HEAD~1", "--", "README.md"], ["diff-tree", "-p", "--full-diff", "HEAD~1", "--", "README.md"]]) {
			assert.match(widened.git(...args), /canary-widened/u, args.join(" "));
		}
		for (const args of [["diff", "-C", "-C", "HEAD~1", "HEAD"], ["show", "-C", "-C", "HEAD"], ["log", "-p", "-C", "-C", "--all"], ["diff", "--find-copies", "--find-copies", "HEAD~1", "HEAD"], ["diff-tree", "-p", "-C", "-C", "HEAD"]]) {
			assert.match(widened.git(...args), /canary-widened/u, args.join(" "));
		}
	});
	eachExact([
		"git log -p --full-diff -- README.md", "git show --full-diff HEAD~1 -- README.md", "git diff --full-diff HEAD~2 HEAD~1 -- README.md", "git diff-tree -p --full-diff HEAD~1 -- README.md",
		"git diff -C -C HEAD~1 HEAD", "git diff --find-copies --find-copies HEAD~1 HEAD", "git diff -C --find-copies HEAD~1 HEAD", "git show -C -C HEAD", "git log -p -C -C --all", "git log -p -C -C HEAD~1..HEAD",
		"git diff-tree -p -C -C HEAD",
		// One -C is exact too: the flag is exact in any count (rights/git-flags.ts); the setting diff.renames=copies is not a second -C (probed, rights/git-config.ts).
		"git diff -C HEAD~1 HEAD", "git show --find-copies HEAD", "git log -p -C HEAD~1..HEAD",
		// A log of one pathspec is as wide as its whole walk (log.follow).
		"git log -p -- README.md",
	], bound);
	eachWide([
		"git log -p -- README.md src", "git show HEAD~1 -- README.md", "git diff HEAD~2 HEAD~1 -- README.md", "git diff-tree -p HEAD~1 -- README.md", "git diff HEAD~1 HEAD", "git show HEAD", "git diff -M HEAD~1 HEAD",
		// Without a patch the call prints names and counts only, whatever the flag widens.
		"git log --stat --full-diff -- README.md", "git show --name-only --full-diff HEAD~1 -- README.md", "git diff --stat -C -C HEAD~1 HEAD", "git log --name-status -C -C",
	], bound);
	it("the reason names the flag", async () => {
		assert.match(await why(bash("git diff -C -C HEAD~1 HEAD"), boundWidened) ?? "", /-C/u);
		assert.match(await why(bash("git log -p --full-diff -- README.md"), boundWidened) ?? "", /\.env/u, "the replay now lists the secret");
	});
});

describe("where the worktree cannot be asked", () => {
	const none = (): PathBound => ({});
	const away = (): PathBound => ({ worktree: tracked.nowhere });
	const needsGit = ["git diff", "git diff HEAD~1", "git show", "git show HEAD", "git show HEAD~1 --stat", "git log -p", "git grep KEY", "git grep KEY -- src", "git cat-file -p HEAD", "git diff-tree -p HEAD"];
	eachExact(needsGit, none);
	eachExact(needsGit, away);
	const noGitNeeded = ["git status", "git log --oneline", "git log --stat", "git diff --stat", "git diff --name-only HEAD~2", "git show HEAD:src/a.ts", "git show HEAD:src/a.ts HEAD:docs/b.md", "git blame src/a.ts", "git cat-file -p HEAD:src/a.ts", "git cat-file -t HEAD", "git ls-files", "git rev-parse HEAD", "git shortlog -sn"];
	eachWide(noGitNeeded, none);
	eachWide(noGitNeeded, away);
	it("a secret named in the call is exact whatever the worktree", async () => {
		for (const line of ["git show HEAD:.env", "git blame .env", "git cat-file -p HEAD:.env", "git log -p -- .env", "git grep KEY -- .env", "git diff -- config/secrets.yml"]) {
			for (const bound of [{}, boundTracked, boundClean]) assert.ok(await why(bash(line), bound), line);
		}
	});
});

describe("what a stored width covers is judged again against the repository", () => {
	const cover = (scope: "command" | "tool", scopeKey: string, held: string, asked: string, bound: PathBound): Promise<boolean> => grantCovers({ right: bash(held), scope, scopeKey }, bash(asked), bound);
	it("a command width on git show covers a commit that holds no secret and never the one that adds it, nor the secret by name", async () => {
		assert.equal(await cover("command", "git show", "git show HEAD~1", "git show HEAD~2", boundTracked), true);
		assert.equal(await cover("command", "git show", "git show HEAD~1", "git show HEAD", boundTracked), false);
		assert.equal(await cover("command", "git show", "git show HEAD~1", "git show HEAD:.env", boundTracked), false);
		assert.equal(await cover("command", "git show", "git show HEAD~1", "git show", boundTracked), false);
		assert.equal(await cover("command", "git show", "git show HEAD~1", "git show HEAD", boundClean), true);
	});
	it("a command width on git grep covers a search of non-secret files and never one that reaches the secret", async () => {
		assert.equal(await cover("command", "git grep", "git grep API_KEY -- src", "git grep API_KEY -- docs", boundTracked), true);
		assert.equal(await cover("command", "git grep", "git grep API_KEY -- src", "git grep API_KEY", boundTracked), false);
		assert.equal(await cover("command", "git grep", "git grep API_KEY -- src", "git grep API_KEY HEAD", boundTracked), false);
		assert.equal(await cover("command", "git grep", "git grep API_KEY -- src", "git grep API_KEY", boundClean), true);
	});
	it("a tool width on a shell tool covers names calls and not a content call that reaches the secret", async () => {
		assert.equal(await cover("tool", "Bash", "ls", "git log --oneline", boundTracked), true);
		assert.equal(await cover("tool", "Bash", "ls", "git log --stat", boundTracked), true);
		assert.equal(await cover("tool", "Bash", "ls", "git log -p", boundTracked), false);
		assert.equal(await cover("tool", "Bash", "ls", "git diff", boundTracked), true);
		assert.equal(await cover("tool", "Bash", "ls", "git diff", boundDirty), false);
		assert.equal(await cover("tool", "Bash", "ls", "git grep KEY", boundTracked), false);
	});
	it("resolveScope stores exact for a call that reaches the secret and says why, and the width for one that does not", async () => {
		const reached = await resolveScope(bash("git show HEAD"), "command", boundTracked);
		assert.equal(reached.scope, "exact");
		assert.match(reached.narrowedBecause ?? "", /\.env/u);
		assert.deepEqual(await resolveScope(bash("git show HEAD~1"), "command", boundTracked), { scope: "command", key: "git show" });
		assert.equal((await resolveScope(bash("git grep KEY"), "tool", boundTracked)).scope, "exact");
		assert.deepEqual(await resolveScope(bash("git grep KEY -- src"), "tool", boundTracked), { scope: "tool", key: "Bash" });
	});
});
