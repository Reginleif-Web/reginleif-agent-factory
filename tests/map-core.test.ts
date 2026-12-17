import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { HistoryIngest } from "../src/map/history.js";
import type { MapStore } from "../src/map/store.js";
import type { MapWorld } from "./helpers/map-world.js";

import { MAX_TEXT_FILE_BYTES } from "../src/map/files.js";
import { ensureFresh } from "../src/map/fresh.js";
import { discoverRepository } from "../src/map/git.js";
import { HISTORY_SCOPE, stubHistory } from "../src/map/history.js";
import { acquireUpdateLock, MAP_BUSY } from "../src/map/lock.js";
import { databasePaths, openStore, treeScope } from "../src/map/store.js";
import { messagesFor } from "../src/messages.js";
import { createCountingParser, createMapWorld, ensureOutsideAnyRepository, initRepository, useMapTestTimeout } from "./helpers/map-world.js";

useMapTestTimeout();

let world: MapWorld;

beforeEach(async () => { world = await createMapWorld(); });
afterEach(async () => { await world.dispose(); });

const open = async (options: Parameters<typeof ensureFresh>[2] = {}, cwd: string = world.repo): Promise<MapStore> => {
	const result = await ensureFresh(world.runtime, cwd, options);
	if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
	return world.track(result.value);
};

const paths = (store: MapStore): string[] => (store.db.query("SELECT f.path FROM files f JOIN worktrees w ON w.id = f.worktree_id WHERE w.key = ? ORDER BY f.path").all(store.repo.worktreeKey) as { path: string }[]).map((row) => row.path);
const kinds = (store: MapStore): Record<string, string> => Object.fromEntries((store.db.query("SELECT f.path, f.kind FROM files f JOIN worktrees w ON w.id = f.worktree_id WHERE w.key = ?").all(store.repo.worktreeKey) as { path: string; kind: string }[]).map((row) => [row.path, row.kind]));
const symbolNames = (store: MapStore): string[] => (store.db.query("SELECT s.name FROM symbols s JOIN files f ON f.id = s.file_id JOIN worktrees w ON w.id = f.worktree_id WHERE w.key = ? ORDER BY s.name").all(store.repo.worktreeKey) as { name: string }[]).map((row) => row.name);

const commitAll = (message = "commit"): void => {
	world.git(["add", "-A"]);
	world.git(["commit", "-m", message]);
};

describe("map core: listing", () => {
	test("tracked and untracked-not-ignored files are listed; ignored files are not", async () => {
		await world.write(".gitignore", "ignored.txt\nbuild/\n");
		await world.write("src/a.ts", "function alpha() {}\n");
		await world.write("ignored.txt", "x");
		await world.write("build/out.js", "function gone() {}\n");
		commitAll();
		await world.write("src/untracked.ts", "function beta() {}\n");

		const store = await open({ parser: createCountingParser() });

		expect(paths(store)).toEqual([".gitignore", "src/a.ts", "src/untracked.ts"]);
		expect(symbolNames(store)).toEqual(["alpha", "beta"]);
	});

	test("binary and over-size files are listed without content; a nested repository is one entry", async () => {
		await world.write("bin.dat", "ab\0cd");
		await writeFile(join(world.repo, "huge.ts"), "function huge() {}\n".padEnd(MAX_TEXT_FILE_BYTES + 1, "/"));
		await world.write("text.ts", "function small() {}\n");
		commitAll();
		const nested = join(world.repo, "nested");
		await mkdir(nested, { recursive: true });
		initRepository(nested);
		await writeFile(join(nested, "inner.ts"), "function inner() {}\n");
		world.git(["add", "-A"], nested);
		world.git(["commit", "-m", "inner"], nested);

		const store = await open({ parser: createCountingParser() });

		expect(kinds(store)).toEqual({ "bin.dat": "binary", "huge.ts": "large", "text.ts": "text", nested: "submodule" });
		expect(symbolNames(store)).toEqual(["small"]);
		const hashes = store.db.query("SELECT path, hash FROM files WHERE kind != 'text'").all() as { path: string; hash: string | null }[];
		expect(hashes.every((row) => row.hash === null)).toBe(true);
	});

	test("a registered submodule is one entry and is not entered", async () => {
		// A gitlink entry in the index is all a registered submodule is to the scanner; `git submodule add` would clone (slow, and
		// scanned by antivirus). Any commit sha of the repository serves as the gitlink target.
		await world.write("main.ts", "function main() {}\n");
		commitAll("base");
		const sha = world.git(["rev-parse", "HEAD"]).trim();
		await world.write(".gitmodules", '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./upstream\n');
		world.git(["update-index", "--add", "--cacheinfo", `160000,${sha},vendor/lib`]);
		// The folder with a source file inside: entering it would list and parse the file.
		await world.write("vendor/lib/lib.ts", "function lib() {}\n");
		commitAll();

		const store = await open({ parser: createCountingParser() });

		expect(kinds(store)["vendor/lib"]).toBe("submodule");
		expect(paths(store).some((path) => path.startsWith("vendor/lib/"))).toBe(false);
		expect(symbolNames(store)).toEqual(["main"]);
	});
});

describe("map core: freshness", () => {
	test("an uncommitted edit is visible on the next call", async () => {
		await world.write("a.ts", "function before() {}\n");
		commitAll();
		const parser = createCountingParser();
		expect(symbolNames(await open({ parser }))).toEqual(["before"]);

		await world.write("a.ts", "function after() {}\nfunction more() {}\n");
		const store = await open({ parser });

		expect(symbolNames(store)).toEqual(["after", "more"]);
	});

	test("a deleted file is gone, an added file is there, with their symbols", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		await world.write("b.ts", "function bravo() {}\n");
		commitAll();
		const parser = createCountingParser();
		await open({ parser });

		await world.remove("a.ts");
		await world.write("c.ts", "function charlie() {}\n");
		const store = await open({ parser });

		expect(paths(store)).toEqual(["b.ts", "c.ts"]);
		expect(symbolNames(store)).toEqual(["bravo", "charlie"]);
		expect(store.db.query("SELECT COUNT(*) AS n FROM symbols").get()).toEqual({ n: 2 });
	});

	test("nothing parses when nothing changed, and a touched file with the same content is not parsed again", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		await world.write("b.ts", "function bravo() {}\n");
		commitAll();
		const parser = createCountingParser();
		await open({ parser });
		expect(parser.calls.length).toBe(2);

		await open({ parser });
		expect(parser.calls.length).toBe(2);

		const later = new Date(Date.now() + 60_000);
		await utimes(join(world.repo, "a.ts"), later, later);
		await open({ parser });
		expect(parser.calls.length).toBe(2);
		await open({ parser });
		expect(parser.calls.length).toBe(2);
	});

	test("an edit that keeps the size and the modification time is still found (racy window)", async () => {
		await world.write("a.ts", "function aaaa() {}\n");
		commitAll();
		// A whole second, just now: the stored time is exactly this value, and the row is written within the racy window after it.
		const stamp = new Date(Math.floor(Date.now() / 1000) * 1000);
		await utimes(join(world.repo, "a.ts"), stamp, stamp);
		const parser = createCountingParser();
		await open({ parser });

		await world.write("a.ts", "function bbbb() {}\n");
		await utimes(join(world.repo, "a.ts"), stamp, stamp);
		const store = await open({ parser });

		expect(symbolNames(store)).toEqual(["bbbb"]);
	});

	test("a new parser version parses the supported files again and only those", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		await world.write("notes.txt", "text");
		commitAll();
		await open({ parser: createCountingParser("v1") });
		const second = createCountingParser("v2");

		await open({ parser: second });

		expect(second.calls).toEqual(["a.ts"]);
	});

	test("a file that fails to parse is listed with its error and does not stop the update", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		await world.write("bad.ts", "BROKEN\n");
		await world.write("c.ts", "function charlie() {}\n");
		commitAll();
		const parser = createCountingParser();

		const store = await open({ parser, batchFiles: 1 });

		expect(symbolNames(store)).toEqual(["alpha", "charlie"]);
		const bad = store.db.query("SELECT parse_error FROM files WHERE path = 'bad.ts'").get() as { parse_error: string };
		expect(bad.parse_error).toContain("cannot parse");
		// The failure is remembered: the next call does not try the file again.
		await open({ parser });
		expect(parser.calls.filter((path) => path === "bad.ts").length).toBe(1);
	});

	test("imports resolve to files, also when the target arrives later", async () => {
		await world.write("a.ts", "import \"./b\"\nimport \"./later\"\nimport \"react\"\nfunction alpha() {}\n");
		await world.write("b.ts", "function bravo() {}\n");
		commitAll();
		const parser = createCountingParser();
		let store = await open({ parser });
		const resolved = (): Record<string, string | null> => Object.fromEntries((store.db.query("SELECT e.target, t.path AS resolved FROM edges e LEFT JOIN files t ON t.id = e.to_file_id WHERE e.kind = 'import' ORDER BY e.target").all() as { target: string; resolved: string | null }[]).map((row) => [row.target, row.resolved]));
		expect(resolved()).toEqual({ "./b": "b.ts", "./later": null, react: null });

		await world.write("later.ts", "function later() {}\n");
		store = await open({ parser });

		expect(resolved()).toEqual({ "./b": "b.ts", "./later": "later.ts", react: null });
		await world.remove("b.ts");
		store = await open({ parser });
		expect(resolved()).toEqual({ "./b": null, "./later": "later.ts", react: null });
	});
});

describe("map core: worktrees and keys", () => {
	test("two worktrees of one repository share the history tables and keep separate files", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		const second = `${world.folder}/second`;
		world.git(["worktree", "add", second, "-b", "other"]);
		await world.write("only-second.ts", "function second() {}\n", second);
		const parser = createCountingParser();

		const first = await open({ parser, history: stubHistory });
		first.db.query("INSERT INTO commits (hash, time, author, subject, parents, changed_files) VALUES ('abc', 1, 'a', 'shared', 1, 1)").run();
		const other = await open({ parser, history: stubHistory }, second);

		expect(other.repo.repoKey).toBe(first.repo.repoKey);
		expect(other.repo.worktreeKey).not.toBe(first.repo.worktreeKey);
		expect(other.path).toBe(first.path);
		expect(other.db.query("SELECT subject FROM commits").all()).toEqual([{ subject: "shared" }]);
		expect(paths(first)).toEqual(["a.ts"]);
		expect(paths(other)).toEqual(["a.ts", "only-second.ts"]);
		expect(other.db.query("SELECT COUNT(*) AS n FROM worktrees").get()).toEqual({ n: 2 });
	});

	test("a worktree whose folder is gone is dropped by the next update of another worktree", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		const second = `${world.folder}/second`;
		world.git(["worktree", "add", second, "-b", "other"]);
		const parser = createCountingParser();
		await open({ parser }, second);
		world.git(["worktree", "remove", "--force", second]);

		await world.write("b.ts", "function bravo() {}\n");
		const store = await open({ parser });

		expect(store.db.query("SELECT COUNT(*) AS n FROM worktrees").get()).toEqual({ n: 1 });
		expect(store.db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 2 });
	});

	test("the repository key is the same from a subfolder and different for another repository", async () => {
		await world.write("sub/a.ts", "function alpha() {}\n");
		commitAll();
		const other = `${world.folder}/other-repo`;
		await mkdir(other, { recursive: true });
		initRepository(other);

		const root = await discoverRepository(world.runtime, world.repo);
		const sub = await discoverRepository(world.runtime, `${world.repo}/sub`);
		const different = await discoverRepository(world.runtime, other);

		if (!root.ok || !sub.ok || !different.ok) throw new Error("discovery failed");
		expect(sub.value).toEqual(root.value);
		expect(different.value.repoKey).not.toBe(root.value.repoKey);
		expect(databasePaths(world.runtime, root.value).database).toBe(`${world.folder}/data/maps/${root.value.repoKey}/map.sqlite`);
	});

	test("a folder outside a git repository is refused with a clear code, in the user's language", async () => {
		const plain = `${world.folder}/plain`;
		await mkdir(plain, { recursive: true });
		const restore = ensureOutsideAnyRepository(plain);
		try {
			const result = await ensureFresh(world.runtime, plain);

			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.error.code).toBe("map-not-git-repository");
			expect(result.error.message).toBe(messagesFor("en").map.notGitRepository(plain));
			const russian = await ensureFresh({ ...world.runtime, language: "ru" }, plain);
			expect(russian.ok ? "" : russian.error.message).toBe(messagesFor("ru").map.notGitRepository(plain));
			expect(messagesFor("ru").map.notGitRepository(plain)).not.toBe(messagesFor("en").map.notGitRepository(plain));
		} finally { restore(); }
	});
});

describe("map core: concurrency and interruption", () => {
	test("two parallel calls during an update both answer from a complete map", async () => {
		for (const name of ["a", "b", "c", "d"]) await world.write(`${name}.ts`, `function ${name}fn() {}\n`);
		commitAll();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let entered: () => void = () => undefined;
		const started = new Promise<void>((resolve) => { entered = resolve; });
		let gated = false;
		const parser = createCountingParser("test-1", {
			beforeParse: async () => {
				if (gated) return;
				gated = true;
				entered();
				await gate;
			},
		});

		const first = ensureFresh(world.runtime, world.repo, { parser, batchFiles: 2 });
		await started;
		let secondDone = false;
		const second = ensureFresh(world.runtime, world.repo, { parser, batchFiles: 2 }).then((result) => { secondDone = true; return result; });
		for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setTimeout(resolve, 2));
		// The update is mid-way (the first batch is gated): the second call waits for it instead of answering from half a map.
		expect(secondDone).toBe(false);
		release();
		const [one, two] = await Promise.all([first, second]);

		if (!one.ok || !two.ok) throw new Error("a call failed");
		world.track(one.value);
		world.track(two.value);
		expect(symbolNames(one.value)).toEqual(["afn", "bfn", "cfn", "dfn"]);
		expect(symbolNames(two.value)).toEqual(["afn", "bfn", "cfn", "dfn"]);
		// One update did the work: every file was parsed once.
		expect(parser.calls.length).toBe(4);
	});

	test("a build killed mid-way leaves a consistent map and the next call continues", async () => {
		for (const name of ["a", "b", "c", "d", "e", "f", "g"]) await world.write(`${name}.ts`, `function ${name}fn() {}\n`);
		commitAll();
		const parser = createCountingParser();

		const killed = await ensureFresh(world.runtime, world.repo, {
			parser,
			batchFiles: 2,
			afterBatch: (batch) => { if (batch === 2) throw new Error("killed"); },
		});

		expect(killed.ok).toBe(false);
		expect(parser.calls.length).toBe(4);
		// What the killed build left, read without updating: two batches are in, each file row has its symbols, and the build is marked unfinished.
		const repo = await discoverRepository(world.runtime, world.repo);
		if (!repo.ok) throw new Error("discovery failed");
		const left = world.track(await openStore(world.runtime, repo.value));
		expect(left.db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 4 });
		expect(left.db.query("SELECT COUNT(*) AS n FROM files f WHERE NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_id = f.id)").get()).toEqual({ n: 0 });
		expect(left.getBuildState(treeScope(repo.value.worktreeKey))?.unfinished).toBe(true);
		const resumed = await open({ parser });

		expect(parser.calls.length).toBe(7);
		expect(paths(resumed)).toEqual(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"]);
		expect(symbolNames(resumed)).toEqual(["afn", "bfn", "cfn", "dfn", "efn", "ffn", "gfn"]);
		expect(resumed.getBuildState(treeScope(resumed.repo.worktreeKey))?.unfinished).toBe(false);
		expect(resumed.db.query("SELECT COUNT(*) AS n FROM files f WHERE f.kind = 'text' AND NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_id = f.id)").get()).toEqual({ n: 0 });
	});

	test("a call gives up with a clear code when another update holds the lock past the wait limit", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		const root = await discoverRepository(world.runtime, world.repo);
		if (!root.ok) throw new Error("discovery failed");
		await open({ parser: createCountingParser() });
		const held = await acquireUpdateLock(world.runtime, databasePaths(world.runtime, root.value).lock);
		if (!held.ok) throw new Error("lock refused");
		await world.write("a.ts", "function changed() {}\n");
		let now = 0;
		const clock = { ...world.runtime.clock, now: () => new Date((now += 1000)) };

		const result = await ensureFresh({ ...world.runtime, clock }, world.repo, { parser: createCountingParser(), lockWaitLimitMs: 5000 });
		held.value.release();

		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error.code).toBe(MAP_BUSY);
		const after = await open({ parser: createCountingParser() });
		expect(symbolNames(after)).toEqual(["changed"]);
	});
});

describe("map core: schema version and history seam", () => {
	test("a new schema version rebuilds the map on first use", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		const parser = createCountingParser();
		const first = await open({ parser, schemaVersion: 1 });
		first.db.query("INSERT INTO commits (hash, time, author, subject, parents, changed_files) VALUES ('abc', 1, 'a', 'old', 1, 1)").run();
		first.close();

		const second = await open({ parser, schemaVersion: 2 });

		expect(second.stamp).not.toBe(first.stamp);
		expect(second.getMeta("schema")).toBe(second.stamp);
		// The fake row of the old schema is gone; the history is read again from git.
		expect(second.db.query("SELECT subject FROM commits").all()).toEqual([{ subject: "commit" }]);
		expect(symbolNames(second)).toEqual(["alpha"]);
		expect(parser.calls).toEqual(["a.ts", "a.ts"]);
		// The same version again changes nothing.
		await open({ parser, schemaVersion: 2 });
		expect(parser.calls.length).toBe(2);
	});

	test("the history seam runs when due, and an interrupted history is run again", async () => {
		await world.write("a.ts", "function alpha() {}\n");
		commitAll();
		let due = true;
		let failNext = true;
		const updates: number[] = [];
		const history: HistoryIngest = {
			needsUpdate: async () => due,
			update: async (context) => {
				updates.push(updates.length);
				if (failNext) {
					failNext = false;
					throw new Error("history killed");
				}
				context.store.setLastCommit(HISTORY_SCOPE, "deadbeef");
				due = false;
			},
		};
		const parser = createCountingParser();

		const failed = await ensureFresh(world.runtime, world.repo, { parser, history });
		expect(failed.ok).toBe(false);
		due = false;
		const store = await open({ parser, history });

		// The unfinished mark alone brought the history back although it no longer said it was due.
		expect(updates.length).toBe(2);
		expect(store.getBuildState(HISTORY_SCOPE)).toMatchObject({ unfinished: false, lastCommit: "deadbeef" });
		await open({ parser, history });
		expect(updates.length).toBe(2);
	});
});
