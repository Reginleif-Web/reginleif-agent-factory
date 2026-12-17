import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { HistoryIngest } from "../src/map/history.js";
import type { MapRuntime } from "../src/map/runtime.js";
import type { MapStore } from "../src/map/store.js";
import type { MapWorld } from "./helpers/map-world.js";

import { ensureFresh } from "../src/map/fresh.js";
import { HISTORY_SCOPE } from "../src/map/history.js";
import { COCHANGE_MAX_FILES, createGitHistory, parseGitLog, worktreeScope } from "../src/map/history-ingest.js";
import { mapRangeToHead, parseHunks, pathHistory, relatedFiles, searchCommits, symbolHistory } from "../src/map/history-query.js";
import { createCountingParser, createMapWorld, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

let world: MapWorld;

beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => { await world.dispose(); });

// Each call brings the map up to date as a command would and returns the open store; the previous stores of the test stay open (a
// reader holding an old connection is the normal case).
const open = async (options: { history?: HistoryIngest; runtime?: MapRuntime } = {}, cwd: string = world.repo): Promise<MapStore> => {
	const result = await ensureFresh(options.runtime ?? world.runtime, cwd, { parser: createCountingParser(), history: options.history });
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	return world.track(result.value);
};

const commitFile = async (path: string, text: string, message: string): Promise<string> => {
	await world.write(path, text);
	world.git(["add", "-A"]);
	world.git(["commit", "-m", message]);
	return world.git(["rev-parse", "HEAD"]);
};

const subjects = (store: MapStore, path: string): string[] => pathHistory(store, path, 100).commits.map((commit) => commit.subject);
const wid = (store: MapStore): number => store.worktree?.id ?? -1;
// The commits of the store's worktree.
const hashesInStore = (store: MapStore): string[] => (store.db.query("SELECT c.hash AS hash FROM commits c JOIN commit_members m ON m.commit_id = c.id WHERE m.worktree_id = ? ORDER BY c.id").all(wid(store)) as { hash: string }[]).map((row) => row.hash);
const pairCount = (store: MapStore, a: string, b: string): number => (store.db.query("SELECT commits FROM cochange WHERE worktree_id = ? AND path_a = ? AND path_b = ?").get(wid(store), a < b ? a : b, a < b ? b : a) as { commits: number } | null)?.commits ?? 0;
const fileCount = (store: MapStore, path: string): number => (store.db.query("SELECT commits FROM file_history WHERE worktree_id = ? AND path = ?").get(wid(store), path) as { commits: number } | null)?.commits ?? 0;
const tableCount = (store: MapStore, table: string): number => (store.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("map history: reading git log", () => {
	test("parseGitLog reads commits, binary counts, renames and a subject that holds the field separator", () => {
		const text = [
			"\u0001aaa\u001fp1 p2\u001f100\u001fAnn\u001fMerge\u001fx\u001f\0\n",
			"\u0001bbb\u001fp1\u001f200\u001fBob\u001fMove it\u001f\0\n1\t2\tsrc/a.ts\0-\t-\timg.png\0",
			"5\t0\t\0old/name.ts\0new/name.ts\0\u0001ccc\u001f\u001f300\u001fCy\u001fRoot\u001f\0\n3\t0\tz.ts\0",
		].join("");

		const commits = parseGitLog(text);

		expect(commits.map((commit) => [commit.hash, commit.parents, commit.time, commit.author, commit.subject])).toEqual([
			["aaa", 2, 100, "Ann", "Merge\u001fx"],
			["bbb", 1, 200, "Bob", "Move it"],
			["ccc", 0, 300, "Cy", "Root"],
		]);
		expect(commits[0]?.files).toEqual([]);
		expect(commits[1]?.files).toEqual([
			{ path: "src/a.ts", oldPath: null, added: 1, removed: 2 },
			{ path: "img.png", oldPath: null, added: null, removed: null },
			{ path: "new/name.ts", oldPath: "old/name.ts", added: 5, removed: 0 },
		]);
		expect(commits[2]?.files).toEqual([{ path: "z.ts", oldPath: null, added: 3, removed: 0 }]);
	});

	test("a new commit becomes visible and only the new commit is read; the subject is searchable", async () => {
		await commitFile("a.ts", "one\n", "feat: add alpha module");
		const first = await open();
		expect(subjects(first, "a.ts")).toEqual(["feat: add alpha module"]);
		const idBefore = (first.db.query("SELECT id FROM commits").get() as { id: number }).id;

		await commitFile("a.ts", "two\n", "fix: alpha rounding");
		const logCalls: string[][] = [];
		const counting: MapRuntime = { ...world.runtime, process: { ...world.runtime.process, run: async (command, args, options) => { if (args[0] === "log") logCalls.push([...args]); return world.runtime.process.run(command, args, options); } } };
		const second = await open({ runtime: counting });

		expect(subjects(second, "a.ts")).toEqual(["fix: alpha rounding", "feat: add alpha module"]);
		expect((second.db.query("SELECT id FROM commits ORDER BY id LIMIT 1").get() as { id: number }).id).toBe(idBefore);
		expect(logCalls).toHaveLength(1);
		expect(logCalls[0]?.filter((arg) => /^[0-9a-f]{40}$/u.test(arg))).toHaveLength(1);
		expect(searchCommits(second, "alpha").commits.map((commit) => commit.subject).sort()).toEqual(["feat: add alpha module", "fix: alpha rounding"]);
		expect(searchCommits(second, "rounding")).toMatchObject({ total: 1 });
		expect(searchCommits(second, "nothing-like-this")).toEqual({ commits: [], total: 0 });
		expect(second.getBuildState(worktreeScope(HISTORY_SCOPE, second.repo.worktreeKey))).toMatchObject({ unfinished: false, lastCommit: world.git(["rev-parse", "HEAD"]) });
	});

	test("a repository without commits has an empty history, and the first commit then appears", async () => {
		const empty = await open();
		expect(tableCount(empty, "commits")).toBe(0);
		expect(empty.getBuildState(worktreeScope(HISTORY_SCOPE, empty.repo.worktreeKey))?.lastCommit ?? null).toBeNull();

		await commitFile("a.ts", "x\n", "first");
		const next = await open();
		expect(subjects(next, "a.ts")).toEqual(["first"]);
	});

	test("a renamed file keeps its history under the new name", async () => {
		await commitFile("old.ts", "line one\nline two\nline three\nline four\n", "create old");
		await commitFile("old.ts", "line one\nline two changed\nline three\nline four\n", "edit old");
		world.git(["mv", "old.ts", "new.ts"]);
		world.git(["commit", "-m", "rename to new"]);
		await commitFile("new.ts", "line one\nline two changed\nline three\nline four\nline five\n", "edit new");

		const store = await open();
		const history = pathHistory(store, "new.ts", 100);

		expect(history.commits.map((commit) => commit.subject)).toEqual(["edit new", "rename to new", "edit old", "create old"]);
		expect(history.commits.map((commit) => commit.path)).toEqual(["new.ts", "new.ts", "old.ts", "old.ts"]);
		expect(history.commits[1]?.oldPath).toBe("old.ts");
		expect(history.total).toBe(4);
		expect(pathHistory(store, "new.ts", 2)).toMatchObject({ total: 4, commits: [{ subject: "edit new" }, { subject: "rename to new" }] });
	});
});

describe("map history: branch switch and rewritten history leave no stale commits", () => {
	test("switching branches and back replaces the commits and the counts", async () => {
		await commitFile("a.ts", "a1\n", "base a");
		await commitFile("b.ts", "b1\n", "base b");
		world.git(["checkout", "-b", "feature"]);
		await world.write("a.ts", "a2\n");
		await world.write("b.ts", "b2\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "feature touches a and b"]);
		world.git(["checkout", "main"]);
		await world.write("c.ts", "c1\n");
		await world.write("a.ts", "a3\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "main touches a and c"]);

		const onMain = await open();
		expect(subjects(onMain, "a.ts")).toEqual(["main touches a and c", "base a"]);
		expect(pairCount(onMain, "a.ts", "c.ts")).toBe(1);

		world.git(["checkout", "feature"]);
		const onFeature = await open();
		expect(subjects(onFeature, "a.ts")).toEqual(["feature touches a and b", "base a"]);
		expect(subjects(onFeature, "c.ts")).toEqual([]);
		expect(pairCount(onFeature, "a.ts", "c.ts")).toBe(0);
		expect(pairCount(onFeature, "a.ts", "b.ts")).toBe(1);
		expect(fileCount(onFeature, "c.ts")).toBe(0);
		expect(searchCommits(onFeature, "main").total).toBe(0);
		expect(hashesInStore(onFeature)).toHaveLength(3);

		world.git(["checkout", "main"]);
		const back = await open();
		expect(subjects(back, "a.ts")).toEqual(["main touches a and c", "base a"]);
		expect(searchCommits(back, "feature").total).toBe(0);
		expect(pairCount(back, "a.ts", "b.ts")).toBe(0);
	});

	test("an amended commit replaces the old one: no stale hash, subject or count", async () => {
		await commitFile("a.ts", "a1\n", "base");
		await world.write("a.ts", "a2\n");
		await world.write("b.ts", "b1\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "work in progress"]);
		const oldHash = world.git(["rev-parse", "HEAD"]);
		const before = await open();
		expect(pairCount(before, "a.ts", "b.ts")).toBe(1);

		world.git(["reset", "--soft", "HEAD~1"]);
		world.git(["reset", "b.ts"]);
		world.git(["commit", "-m", "work done"]);
		const after = await open();

		expect(hashesInStore(after)).not.toContain(oldHash);
		expect(subjects(after, "a.ts")).toEqual(["work done", "base"]);
		expect(subjects(after, "b.ts")).toEqual([]);
		expect(pairCount(after, "a.ts", "b.ts")).toBe(0);
		expect(fileCount(after, "a.ts")).toBe(2);
		expect(searchCommits(after, "progress").total).toBe(0);
		expect(searchCommits(after, "done").total).toBe(1);
		expect(hashesInStore(after).sort()).toEqual(world.git(["rev-list", "HEAD"]).split("\n").sort());
	});

	test("a hard reset drops the commits above it, and a rebase that drops the base commit is followed", async () => {
		await commitFile("a.ts", "1\n", "one");
		await commitFile("a.ts", "2\n", "two");
		await commitFile("b.ts", "3\n", "three");
		const full = await open();
		expect(tableCount(full, "commits")).toBe(3);

		world.git(["reset", "--hard", "HEAD~2"]);
		const reset = await open();
		expect(subjects(reset, "a.ts")).toEqual(["one"]);
		expect(subjects(reset, "b.ts")).toEqual([]);
		expect(tableCount(reset, "commits")).toBe(1);

		await commitFile("a.ts", "2b\n", "two again");
		await commitFile("c.ts", "4\n", "four");
		const beforeRebase = await open();
		expect(subjects(beforeRebase, "a.ts")).toEqual(["two again", "one"]);
		world.git(["rebase", "--onto", "HEAD~2", "HEAD~1"]);
		const rebased = await open();
		expect(hashesInStore(rebased).sort()).toEqual(world.git(["rev-list", "HEAD"]).split("\n").sort());
		expect(subjects(rebased, "c.ts")).toEqual(["four"]);
		expect(subjects(rebased, "a.ts")).toEqual(["one"]);
	});

	test("an update killed halfway on one branch leaves nothing stale after a switch to another", async () => {
		await commitFile("base.ts", "0\n", "base");
		world.git(["checkout", "-b", "left"]);
		await commitFile("left.ts", "l\n", "left one");
		await commitFile("left.ts", "l2\n", "left two");
		world.git(["checkout", "-b", "right", "main"]);
		await commitFile("right.ts", "r\n", "right one");

		// "base" is read completely and is the last commit seen; both branches are descendants of it, so without the mark of an
		// unfinished read the next update from "right" would only read what is new on top of "base" and keep the stale "left one".
		world.git(["checkout", "main"]);
		await open();
		// One commit per step; the second step of the update on "left" fails like a killed process would.
		let logCalls = 0;
		const dying: MapRuntime = { ...world.runtime, process: { ...world.runtime.process, run: async (command, args, options) => {
			if (args[0] === "log") {
				logCalls += 1;
				if (logCalls === 2) return { ok: false, error: "killed" };
			}
			return world.runtime.process.run(command, args, options);
		} } };
		world.git(["checkout", "left"]);
		const failed = await ensureFresh(dying, world.repo, { parser: createCountingParser(), history: createGitHistory(HISTORY_SCOPE, { chunkCommits: 1, parallel: 1 }) });
		expect(failed.ok).toBe(false);
		// The commits of "left" read before the kill are in the tables now.
		const peek = await open({ history: { needsUpdate: async () => false, update: async () => undefined } });
		expect(subjects(peek, "left.ts")).toEqual(["left one"]);

		world.git(["checkout", "right"]);
		const store = await open({ history: createGitHistory(HISTORY_SCOPE, { chunkCommits: 1 }) });

		expect(hashesInStore(store).sort()).toEqual(world.git(["rev-list", "HEAD"]).split("\n").sort());
		expect(subjects(store, "left.ts")).toEqual([]);
		expect(subjects(store, "right.ts")).toEqual(["right one"]);
		expect(fileCount(store, "left.ts")).toBe(0);
	});

	test("two worktrees on different branches each get their own branch's history from the shared tables", async () => {
		await commitFile("a.ts", "1\n", "base");
		const second = `${world.folder}/second`;
		world.git(["worktree", "add", second, "-b", "other"]);
		await world.write("only-other.ts", "o\n", second);
		world.git(["add", "-A"], second);
		world.git(["commit", "-m", "other work"], second);
		await commitFile("only-main.ts", "m\n", "main work");

		const main = await open();
		expect(subjects(main, "only-main.ts")).toEqual(["main work"]);
		const other = await open({}, second);
		expect(subjects(other, "only-other.ts")).toEqual(["other work"]);
		expect(subjects(other, "only-main.ts")).toEqual([]);
		const mainAgain = await open();
		expect(subjects(mainAgain, "only-main.ts")).toEqual(["main work"]);
		expect(subjects(mainAgain, "only-other.ts")).toEqual([]);
	});

	test("worktrees on diverged branches, updated alternately and at the same moment, each answer only their own branch", async () => {
		await world.write("shared.ts", "0\n");
		await world.write("x.ts", "0\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "base touches shared and x"]);
		const second = `${world.folder}/second`;
		world.git(["worktree", "add", second, "-b", "other"]);
		await world.write("shared.ts", "m\n");
		await world.write("m.ts", "m\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "main shared and m"]);
		await world.write("shared.ts", "o\n", second);
		await world.write("o.ts", "o\n", second);
		world.git(["add", "-A"], second);
		world.git(["commit", "-m", "other shared and o"], second);

		// What one worktree answers must be its own branch's, whatever the other worktree's history holds in the shared tables.
		const expectOwn = (store: MapStore, root: string, own: string, foreign: string, ownFile: string, foreignFile: string, ownCommits: number): void => {
			expect(subjects(store, "shared.ts")).toHaveLength(ownCommits + 1);
			expect(subjects(store, "shared.ts").every((subject) => subject.startsWith(own) || subject.startsWith("base"))).toBe(true);
			expect(pairCount(store, "shared.ts", ownFile)).toBe(ownCommits);
			expect(pairCount(store, "shared.ts", foreignFile)).toBe(0);
			expect(fileCount(store, "shared.ts")).toBe(ownCommits + 1);
			expect(relatedFiles(store, "shared.ts", { existingOnly: false }).files.map((file) => file.path).sort()).toEqual([ownFile, "x.ts"]);
			expect(pathHistory(store, foreignFile).commits).toEqual([]);
			expect(searchCommits(store, foreign).total).toBe(0);
			expect(hashesInStore(store).sort()).toEqual(world.git(["rev-list", "HEAD"], root).split("\n").sort());
		};
		const expectViews = (main: MapStore, other: MapStore, commits: number): void => {
			expectOwn(main, world.repo, "main", "other", "m.ts", "o.ts", commits);
			expectOwn(other, second, "other", "main", "o.ts", "m.ts", commits);
		};

		const [first, firstOther] = await Promise.all([open(), open({}, second)]);
		expectViews(first, firstOther, 1);

		// Alternately: each update leaves the other worktree's answers as they were, also on the connections opened before it.
		const otherAgain = await open({}, second);
		const mainAgain = await open();
		expectViews(mainAgain, otherAgain, 1);
		expectViews(first, firstOther, 1);

		// New commits on both branches, updated at the same moment.
		await world.write("shared.ts", "m2\n");
		await world.write("m.ts", "m2\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "main shared and m again"]);
		await world.write("shared.ts", "o2\n", second);
		await world.write("o.ts", "o2\n", second);
		world.git(["add", "-A"], second);
		world.git(["commit", "-m", "other shared and o again"], second);
		const [mainLast, otherLast] = await Promise.all([open(), open({}, second)]);
		expectViews(mainLast, otherLast, 2);
		// A reader that still holds a connection from before sees its worktree's last state, never the other branch's commits.
		expect(searchCommits(first, "other").total).toBe(0);
		expect(searchCommits(firstOther, "main").total).toBe(0);

		// The shared base commit is stored once; a removed worktree takes its own commits with it at the next update.
		expect(tableCount(mainLast, "commits")).toBe(5);
		world.git(["worktree", "remove", "--force", second]);
		await world.write("y.ts", "y\n");
		const afterRemoval = await open();
		expect(tableCount(afterRemoval, "commits")).toBe(3);
		expectOwn(afterRemoval, world.repo, "main", "other", "m.ts", "o.ts", 2);
	});
});

describe("map history: co-change", () => {
	test("counts commits per pair and per file, ranks neighbours, and leaves out files that no longer exist", async () => {
		await world.write("a.ts", "1\n");
		await world.write("b.ts", "1\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "a and b"]);
		await world.write("a.ts", "2\n");
		await world.write("b.ts", "2\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "a and b again"]);
		await world.write("a.ts", "3\n");
		await world.write("c.ts", "1\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "a and c"]);
		await world.write("a.ts", "4\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "a alone"]);

		const store = await open();

		expect(pairCount(store, "a.ts", "b.ts")).toBe(2);
		expect(pairCount(store, "a.ts", "c.ts")).toBe(1);
		expect(pairCount(store, "b.ts", "c.ts")).toBe(0);
		expect(fileCount(store, "a.ts")).toBe(4);
		expect(fileCount(store, "b.ts")).toBe(2);
		const related = relatedFiles(store, "a.ts");
		expect(related.files.map((file) => [file.path, file.commits, file.fileCommits])).toEqual([["b.ts", 2, 2], ["c.ts", 1, 1]]);
		expect(related).toMatchObject({ total: 2, pathCommits: 4 });
		expect(relatedFiles(store, "b.ts").files.map((file) => file.path)).toEqual(["a.ts"]);
		expect(relatedFiles(store, "a.ts", { minCommits: 2 }).files.map((file) => file.path)).toEqual(["b.ts"]);
		expect(relatedFiles(store, "a.ts", { limit: 1 })).toMatchObject({ total: 2, files: [{ path: "b.ts" }] });

		world.git(["rm", "-q", "b.ts"]);
		world.git(["commit", "-m", "remove b"]);
		const afterRemoval = await open();
		expect(relatedFiles(afterRemoval, "a.ts").files.map((file) => file.path)).toEqual(["c.ts"]);
		expect(relatedFiles(afterRemoval, "a.ts", { existingOnly: false }).files.map((file) => file.path)).toEqual(["b.ts", "c.ts"]);
	});

	test("merge commits and mass commits create no pairs, a commit of exactly the threshold does", async () => {
		await commitFile("base.ts", "0\n", "base");
		world.git(["checkout", "-b", "feature"]);
		await commitFile("f.ts", "f\n", "feature file");
		world.git(["checkout", "main"]);
		await commitFile("m.ts", "m\n", "main file");
		world.git(["merge", "--no-ff", "-m", "merge feature", "feature"]);
		for (let index = 0; index < COCHANGE_MAX_FILES + 1; index += 1) await world.write(`mass/file${index}.ts`, `${index}\n`);
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "mass import"]);
		for (let index = 0; index < COCHANGE_MAX_FILES; index += 1) await world.write(`edge/file${index}.ts`, `${index}\n`);
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "edge import"]);

		const store = await open();

		const merge = store.db.query("SELECT parents, changed_files AS files FROM commits WHERE subject = 'merge feature'").get() as { parents: number; files: number };
		expect(merge).toEqual({ parents: 2, files: 0 });
		expect(pairCount(store, "f.ts", "m.ts")).toBe(0);
		expect(pairCount(store, "base.ts", "m.ts")).toBe(0);
		expect(pairCount(store, "mass/file0.ts", "mass/file1.ts")).toBe(0);
		expect(fileCount(store, "mass/file0.ts")).toBe(0);
		expect(pairCount(store, "edge/file0.ts", "edge/file1.ts")).toBe(1);
		expect(tableCount(store, "cochange")).toBe((COCHANGE_MAX_FILES * (COCHANGE_MAX_FILES - 1)) / 2);
		// A mass commit is still part of the history of its files.
		expect(subjects(store, "mass/file0.ts")).toEqual(["mass import"]);
		expect(searchCommits(store, "mass").total).toBe(1);
	});

	test("removing a mass commit from the history does not disturb the counts of the others", async () => {
		await commitFile("a.ts", "1\n", "a one");
		await world.write("a.ts", "2\n");
		await world.write("b.ts", "2\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "a and b"]);
		for (let index = 0; index < COCHANGE_MAX_FILES + 1; index += 1) await world.write(`mass/file${index}.ts`, `${index}\n`);
		await world.write("a.ts", "3\n");
		world.git(["add", "-A"]);
		world.git(["commit", "-m", "mass with a"]);
		const before = await open();
		expect(pairCount(before, "a.ts", "b.ts")).toBe(1);
		expect(fileCount(before, "a.ts")).toBe(2);

		world.git(["reset", "--hard", "HEAD~1"]);
		const after = await open();

		expect(pairCount(after, "a.ts", "b.ts")).toBe(1);
		expect(fileCount(after, "a.ts")).toBe(2);
		expect(tableCount(after, "commits")).toBe(2);
	});
});

describe("map history: history of a symbol", () => {
	const source = (alpha: string, beta: string, extra = ""): string => `export function alpha() {\n\treturn ${alpha};\n}\nexport function beta() {\n\treturn ${beta};\n}\n${extra}`;
	const ALPHA = { startLine: 1, endLine: 3 };
	const BETA = { startLine: 4, endLine: 6 };

	const symbol = async (store: MapStore, range: { startLine: number; endLine: number }, runtime: MapRuntime = world.runtime) => {
		const result = await symbolHistory(runtime, store, { path: "m.ts", name: "x", ...range });
		if (!result.ok) throw new Error(result.error.message);
		return result.value;
	};
	const symbolSubjects = (history: { commits: { subject: string }[] }): string[] => history.commits.map((commit) => commit.subject);

	test("follows the line range: edits inside the range count, edits outside do not", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		await commitFile("m.ts", source("2", "1"), "change alpha");
		await commitFile("m.ts", source("2", "3"), "change beta");
		await commitFile("m.ts", source("4", "3"), "change alpha again");
		const store = await open();

		expect(symbolSubjects(await symbol(store, ALPHA))).toEqual(["change alpha again", "change alpha", "create both"]);
		expect(symbolSubjects(await symbol(store, BETA))).toEqual(["change beta", "create both"]);
	});

	test("lines added above the symbol move the range and the commits are still its own", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		await commitFile("m.ts", `// header\n// more header\n${source("1", "1")}`, "add header");
		await commitFile("m.ts", `// header\n// more header\n${source("1", "5")}`, "change beta");
		const store = await open();

		// beta is now at lines 6-8.
		const beta = await symbol(store, { startLine: 6, endLine: 8 });

		expect(symbolSubjects(beta)).toEqual(["change beta", "create both"]);
	});

	test("an uncommitted edit above shifts the range onto HEAD's lines; one inside it is flagged", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		await commitFile("m.ts", source("1", "2"), "change beta");
		await world.write("m.ts", `// uncommitted one\n// uncommitted two\n${source("1", "2")}`);
		const shifted = await open();

		const above = await symbol(shifted, { startLine: 6, endLine: 8 });
		expect(symbolSubjects(above)).toEqual(["change beta", "create both"]);
		expect(above).toMatchObject({ inHead: true, uncommittedInRange: false });

		await world.write("m.ts", source("1", "uncommitted"));
		const edited = await open();
		const inside = await symbol(edited, BETA);
		expect(symbolSubjects(inside)).toEqual(["change beta", "create both"]);
		expect(inside.uncommittedInRange).toBe(true);

		await world.write("m.ts", `${source("1", "2")}export function gamma() {\n\treturn 1;\n}\n`);
		const added = await open();
		const gamma = await symbol(added, { startLine: 7, endLine: 9 });
		expect(gamma).toMatchObject({ commits: [], inHead: true, uncommittedInRange: true });
	});

	test("a file that is not in HEAD has no history", async () => {
		await commitFile("other.ts", "x\n", "other");
		await world.write("m.ts", source("1", "1"));
		const store = await open();

		expect(await symbol(store, ALPHA)).toMatchObject({ commits: [], inHead: false, total: 0 });
	});

	test("the cache answers without git while the file hash and its commits are unchanged, and is bypassed after a change", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		await commitFile("m.ts", source("2", "1"), "change alpha");
		const gitCalls: string[][] = [];
		const counting: MapRuntime = { ...world.runtime, process: { ...world.runtime.process, run: async (command, args, options) => { gitCalls.push([...args]); return world.runtime.process.run(command, args, options); } } };
		const store = await open();

		const first = await symbol(store, ALPHA, counting);
		const callsAfterFirst = gitCalls.length;
		const again = await symbol(store, ALPHA, counting);

		expect(first.cached).toBe(false);
		expect(callsAfterFirst).toBeGreaterThan(0);
		expect(again).toMatchObject({ cached: true });
		expect(symbolSubjects(again)).toEqual(symbolSubjects(first));
		expect(gitCalls).toHaveLength(callsAfterFirst);
		expect(tableCount(store, "symbol_history")).toBe(1);

		// Another commit that changes the file: new hash and token, computed again, the old row replaced.
		await commitFile("m.ts", source("3", "1"), "change alpha once more");
		const next = await open();
		const fresh = await symbol(next, ALPHA, counting);
		expect(fresh.cached).toBe(false);
		expect(symbolSubjects(fresh)).toEqual(["change alpha once more", "change alpha", "create both"]);
		expect(tableCount(next, "symbol_history")).toBe(1);
	});

	test("writing the symbol-history cache does not move the map generation", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		const store = await open();
		const generation = store.generation();

		expect((await symbol(store, ALPHA)).cached).toBe(false);
		expect(tableCount(store, "symbol_history")).toBe(1);

		expect(store.generation()).toBe(generation);
	});

	test("the same content with other commits is not served from the cache (a change and its revert)", async () => {
		await commitFile("m.ts", source("1", "1"), "create both");
		const store = await open();
		expect(symbolSubjects(await symbol(store, ALPHA))).toEqual(["create both"]);

		await commitFile("m.ts", source("2", "1"), "change alpha");
		await commitFile("m.ts", source("1", "1"), "revert alpha");
		const next = await open();
		const history = await symbol(next, ALPHA);

		expect(history.cached).toBe(false);
		expect(symbolSubjects(history)).toEqual(["revert alpha", "change alpha", "create both"]);
	});
});

describe("map history: range mapping", () => {
	test("maps ranges through hunks of an uncommitted diff", () => {
		const diff = "@@ -0,0 +1,2 @@\n+a\n+b\n@@ -10,2 +12,3 @@\n-x\n-y\n+p\n+q\n+r\n@@ -20,3 +23,0 @@\n-gone\n-gone\n-gone\n";
		const hunks = parseHunks(diff);

		expect(hunks).toEqual([{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }, { oldStart: 10, oldCount: 2, newStart: 12, newCount: 3 }, { oldStart: 20, oldCount: 3, newStart: 23, newCount: 0 }]);
		expect(mapRangeToHead(hunks, 5, 8)).toEqual({ start: 3, end: 6, changed: false });
		expect(mapRangeToHead(hunks, 12, 14)).toEqual({ start: 10, end: 11, changed: true });
		expect(mapRangeToHead(hunks, 1, 2)).toEqual({ start: 1, end: 0, changed: true });
		expect(mapRangeToHead(hunks, 30, 40)).toEqual({ start: 30, end: 40, changed: false });
	});
});
