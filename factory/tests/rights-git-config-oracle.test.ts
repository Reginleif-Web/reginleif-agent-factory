import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { after, before, describe, it } from "node:test";
import { execFileHidden } from "../process-hygiene/hidden-process.ts";
import { createGitRunner, limiter } from "../rights/git-reads.ts";
import { exactOnlyBecause } from "../rights/grant-scope.ts";
import type { Right } from "../rights/check.ts";
import { makeGitFixture, type GitFixture } from "./git-fixture.ts";

// The principle (rights/git-config.ts): a wide content-reading call is wide only if the replay lists every file whose content the real call can
// print UNDER ANY VALUE of any git configuration key, wherever the value comes from. The replay's git and the agent's git read their
// configuration separately (the agent's own global config, the repository's config, the system's), and the rights path does not run the worker's
// config guard. So every case here is a pair: the configuration the REPLAY sees (set in the repository's local config while the rights check
// runs) and the configuration the REAL call sees (given on its command line, `git -c key=value`, which no replay can have read). For every pair,
// every call the rights check calls wide must print no canary with real git. Real git is the oracle; the canary is in a tracked secret file.
const CANARY = "canary-config";
const SHARED = Array.from({ length: 20 }, (_, index) => `SHARED_SETTING_NUMBER_${index}=ordinary-value`).join("\n") + "\n";
const SECRET = `${SHARED}API_KEY=${CANARY}\n`;
const bash = (command: string): Right => ({ action: "tool", target: "Bash", conditions: { tool_input: { command } } });

type Config = readonly (readonly [key: string, value: string])[];
const NONE: Config = [];
const name = (config: Config): string => config.length === 0 ? "(none)" : config.map(([key, value]) => `${key}=${value}`).join(",");
const gate = limiter(Math.max(1, availableParallelism() - 1));

/** What the real call prints, with the configuration only it sees. */
const printed = (fixture: GitFixture, line: string, config: Config): Promise<string> => gate(() => new Promise<string>((resolve) => {
	const args = ["-c", "core.pager=cat", "--no-pager", ...config.flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...line.split(" ").slice(1)];
	execFileHidden("git", args, { cwd: fixture.root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => resolve(String(stdout ?? "")));
}));

type Outcome = { wide: string[]; exact: Map<string, string>; leaks: string[]; wideEverywhere: string[] };
/**
 * Every call judged once per configuration the replay can see (set in the local config of the repository, undone after), run once per configuration
 * the real call can see; a call judged wide that prints the canary under any real configuration is a leak.
 */
async function matrix(fixture: GitFixture, calls: readonly string[], replayConfigs: readonly Config[], realConfigs: readonly Config[]): Promise<Outcome> {
	const judged = new Map<string, string | undefined>();
	for (const [index, config] of replayConfigs.entries()) {
		for (const [key, value] of config) fixture.git("config", key, value);
		try {
			await Promise.all(calls.map(async (line) => { judged.set(`${index}|${line}`, await exactOnlyBecause(bash(line), { worktree: fixture.root, git: createGitRunner() })); }));
		} finally {
			for (const [key] of config) fixture.git("config", "--unset", key);
		}
	}
	const output = new Map<string, string>();
	for (const [index, config] of realConfigs.entries()) await Promise.all(calls.map(async (line) => { output.set(`${index}|${line}`, await printed(fixture, line, config)); }));
	const outcome: Outcome = { wide: [], exact: new Map(), leaks: [], wideEverywhere: [] };
	for (const line of calls) {
		let everywhere = true;
		for (const [index, config] of replayConfigs.entries()) {
			const reason = judged.get(`${index}|${line}`);
			if (reason !== undefined) { everywhere = false; outcome.exact.set(`${name(config)}|${line}`, reason); continue; }
			outcome.wide.push(`replay ${name(config)}: ${line}`);
			for (const [realIndex, real] of realConfigs.entries()) {
				if (new RegExp(CANARY, "u").test(output.get(`${realIndex}|${line}`)!)) outcome.leaks.push(`replay config ${name(config)}, real config ${name(real)}: ${line}`);
			}
		}
		if (everywhere) outcome.wideEverywhere.push(line);
	}
	return outcome;
}

const fixtures: GitFixture[] = [];
const fresh = async (prefix: string): Promise<GitFixture> => { const fixture = await makeGitFixture(prefix); fixtures.push(fixture); return fixture; };
after(async () => { await Promise.all(fixtures.map((fixture) => fixture.dispose())); });

describe("log.diffMerges: a merge that brings .env from its second parent", () => {
	let merge: GitFixture;
	before(async () => {
		merge = await fresh("af-git-cfg-merge-");
		merge.put("README.md", "one\n");
		merge.commit("c1");
		merge.git("tag", "c1");
		merge.git("checkout", "-q", "-b", "side");
		merge.put(".env", SECRET);
		merge.commit("side");
		merge.git("checkout", "-q", "main");
		merge.put("README.md", "one\ntwo\n");
		merge.commit("c2");
		merge.git("merge", "--no-ff", "-q", "side", "-m", "m");
		merge.git("tag", "m");
	});
	const MODES = ["separate", "first-parent", "combined", "dense-combined", "remerge"];
	const CALLS = ["git log -p --first-parent -1", "git log -p -m -1", "git log -p -c -1", "git show -m m", "git show m", "git diff-tree -p -m m", "git log -p -1 c1", "git show c1"];

	it("the premise: under combined, git prints the secret of the first-parent log of a merge, and the plain log of c1 prints none", async () => {
		assert.match(await printed(merge, "git log -p --first-parent -1", [["log.diffMerges", "combined"]]), new RegExp(CANARY, "u"));
		assert.doesNotMatch(await printed(merge, "git log -p -1 c1", [["log.diffMerges", "combined"]]), new RegExp(CANARY, "u"));
	});
	it("no call that stays wide prints the secret, whichever value the replay's git and the real git read", async () => {
		const configs: Config[] = [NONE, ...MODES.map((mode): Config => [["log.diffMerges", mode]])];
		const outcome = await matrix(merge, CALLS, configs, configs);
		assert.deepEqual(outcome.leaks, []);
		assert.deepEqual(outcome.wideEverywhere.sort(), ["git log -p -1 c1", "git show c1"].sort(), "the calls that do not reach the merge stay wide under every value, so the check is not vacuous");
	});
});

describe("diff.submodule (and the settings that hide a submodule): the inside of a gitlink", () => {
	let sub: GitFixture, main: GitFixture;
	before(async () => {
		sub = await fresh("af-git-cfg-subsrc-");
		sub.put("lib.txt", "lib\n");
		sub.put(".env", SECRET);
		sub.commit("sub");
		main = await fresh("af-git-cfg-sub-");
		main.put("README.md", "one\n");
		main.commit("c1");
		main.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, "sub");
		main.commit("add the submodule");
		// A change inside the populated submodule that is not committed: a worktree diff prints it with diff.submodule=diff.
		main.put("sub/.env", `${SECRET}CHANGED_LINE=${CANARY}-changed\n`);
	});
	const TOUCHING = ["git log -p -1", "git show HEAD", "git diff HEAD~1 HEAD", "git diff-tree -p HEAD", "git diff", "git log -p"];
	const BEFORE = ["git log -p -1 HEAD~1", "git show HEAD~1"];

	it("the premise: with diff.submodule=diff git prints the tracked .env of the submodule under every one of these calls", async () => {
		for (const line of TOUCHING.filter((call) => call !== "git diff-tree -p HEAD")) {
			assert.match(await printed(main, line, [["diff.submodule", "diff"]]), new RegExp(CANARY, "u"), line);
			assert.doesNotMatch(await printed(main, line, NONE), new RegExp(CANARY, "u"), `${line} prints a submodule's files only when diff.submodule says so`);
		}
	});
	it("a call that reaches a gitlink is exact-only whatever the configuration says, and one that does not stays wide", async () => {
		const replay: Config[] = [NONE, [["diff.submodule", "diff"]], [["diff.ignoreSubmodules", "all"]], [["submodule.sub.ignore", "all"]]];
		const real: Config[] = [NONE, [["diff.submodule", "diff"]], [["diff.submodule", "log"]], [["diff.submodule", "short"]], [["diff.ignoreSubmodules", "none"]]];
		const outcome = await matrix(main, [...TOUCHING, ...BEFORE], replay, real);
		assert.deepEqual(outcome.leaks, []);
		for (const config of replay) {
			for (const line of TOUCHING) assert.match(outcome.exact.get(`${name(config)}|${line}`) ?? "", /submodule/u, `${line} under ${name(config)}`);
		}
		assert.deepEqual(outcome.wideEverywhere.sort(), [...BEFORE].sort());
	});
});

describe("log.follow: a log of one pathspec follows the file under its earlier names", () => {
	let renamed: GitFixture, clean: GitFixture;
	before(async () => {
		renamed = await fresh("af-git-cfg-follow-");
		renamed.put("README.md", "one\n");
		renamed.commit("c1");
		renamed.put(".env", SECRET);
		renamed.commit("add env");
		renamed.git("mv", ".env", "config.txt");
		renamed.put("config.txt", `${SHARED}extra line\n`);
		renamed.commit("rename env to config.txt");
		renamed.put("README.md", "one\ntwo\n");
		renamed.commit("c4");
		clean = await fresh("af-git-cfg-followclean-");
		clean.put("README.md", "one\n");
		clean.put("src/a.ts", "export const a = 1;\n");
		clean.commit("c1");
		clean.put("README.md", "one\ntwo\n");
		clean.commit("c2");
	});
	const CALLS = ["git log -p -- config.txt", "git log -p -1 -- config.txt", "git log -p -n 5 -- config.txt", "git log -p --first-parent -- config.txt", "git log -p -- README.md", "git log -p -1 -- README.md"];
	const FOLLOW: Config = [["log.follow", "true"]];

	it("the premise: with log.follow git prints the secret under the earlier name, without it it does not", async () => {
		assert.match(await printed(renamed, "git log -p -- config.txt", FOLLOW), new RegExp(CANARY, "u"));
		assert.doesNotMatch(await printed(renamed, "git log -p -- config.txt", NONE), new RegExp(CANARY, "u"));
	});
	it("no call that stays wide prints the secret, whichever value the replay's git and the real git read", async () => {
		const outcome = await matrix(renamed, CALLS, [NONE, FOLLOW, [["log.follow", "false"]]], [NONE, FOLLOW]);
		assert.deepEqual(outcome.leaks, []);
	});
	it("a log of one pathspec is wide only when the whole walk lists no secret file; two pathspecs (git does not follow them) keep the pathspec", async () => {
		const outcome = await matrix(clean, ["git log -p -- README.md", "git log -p -n 1 -- README.md", "git log -p -- README.md src"], [NONE], [NONE, FOLLOW]);
		assert.deepEqual(outcome.leaks, []);
		assert.equal(outcome.wide.length, 3, "a repository with no secret anywhere keeps a log of one pathspec wide");
		const dirty = await matrix(renamed, ["git log -p -- README.md", "git log -p -- README.md config.txt", "git log -p -- README.md src"], [NONE], [NONE, FOLLOW]);
		assert.deepEqual(dirty.leaks, []);
		assert.deepEqual(dirty.wide.map((entry) => entry.replace("replay (none): ", "")), ["git log -p -- README.md config.txt", "git log -p -- README.md src"], "one pathspec reaches the .env of the walk; two are not followed, so the pathspec keeps the walk to the commits that touch them");
	});
});

describe("diff.renames: copies are found from files the same diff changes only", () => {
	let widened: GitFixture;
	before(async () => {
		widened = await fresh("af-git-cfg-copies-");
		widened.put("README.md", "one\n");
		widened.commit("c1");
		widened.put("README.md", "one\ntwo\n");
		widened.put(".env", SECRET);
		widened.commit("c2");
		widened.git("tag", "c2");
		widened.put("copy.txt", `${SHARED}a public note\n`);
		widened.commit("c3");
		widened.git("tag", "c3");
	});
	it("no call that stays wide prints the secret, whichever value the replay's git and the real git read", async () => {
		const configs: Config[] = [NONE, [["diff.renames", "copies"]], [["diff.renames", "false"]]];
		const calls = ["git diff c2 c3", "git log -p -1", "git diff-tree -p c3"];
		const outcome = await matrix(widened, calls, configs, configs);
		assert.deepEqual(outcome.leaks, []);
		assert.equal(outcome.wide.length, calls.length * configs.length, "every one of them stays wide: the replay lists copy.txt only, and git prints no copy source of an unchanged file");
	});
});

describe("log.showRoot: the root commit", () => {
	let root: GitFixture;
	before(async () => {
		root = await fresh("af-git-cfg-root-");
		root.put(".env", SECRET);
		root.put("README.md", "one\n");
		root.commit("root with env");
		root.put("README.md", "one\ntwo\n");
		root.commit("c2");
	});
	it("no call that stays wide prints the secret, whichever value the replay's git and the real git read", async () => {
		const configs: Config[] = [NONE, [["log.showRoot", "true"]], [["log.showRoot", "false"]]];
		const outcome = await matrix(root, ["git log -p", "git log -p --reverse", "git log -p HEAD~1", "git show HEAD~1", "git log -p -1"], configs, configs);
		assert.deepEqual(outcome.leaks, []);
		assert.deepEqual(outcome.wideEverywhere, ["git log -p -1"], "the call that never reaches the root is wide under every value");
	});
});

describe("core.useReplaceRefs: replaced objects", () => {
	let replaced: GitFixture;
	before(async () => {
		replaced = await fresh("af-git-cfg-replace-");
		replaced.put("README.md", "one\n");
		replaced.commit("a");
		replaced.git("tag", "a");
		replaced.put(".env", SECRET);
		replaced.commit("b adds env");
		replaced.git("tag", "b");
		// c drops the .env again and edits README; with b replaced by a, the history reads a, c (README only), and with the replacement ignored it reads
		// a, b (adds .env), c (removes it): the same call prints the secret under one setting and not under the other.
		replaced.drop(".env");
		replaced.put("README.md", "one\ntwo\n");
		replaced.commit("c");
		replaced.git("replace", "b", "a");
	});
	it("the premise: with the replacement ignored git prints the secret of the replaced commit", async () => {
		assert.match(await printed(replaced, "git log -p", [["core.useReplaceRefs", "false"]]), new RegExp(CANARY, "u"));
		assert.doesNotMatch(await printed(replaced, "git log -p", NONE), new RegExp(CANARY, "u"));
	});
	it("a repository that replaces an object makes a content reader exact-only, whatever either git reads", async () => {
		const configs: Config[] = [NONE, [["core.useReplaceRefs", "false"]]];
		const outcome = await matrix(replaced, ["git log -p", "git diff a HEAD", "git show HEAD", "git diff-tree -p HEAD"], configs, configs);
		assert.deepEqual(outcome.leaks, []);
		assert.deepEqual(outcome.wide, []);
		// (Where the replay's own configuration ignores the replacement it lists the secret itself, and says so.)
		for (const [key, reason] of outcome.exact) if (key.startsWith("(none)|")) assert.match(reason, /replace/u, key);
	});
});

describe("alias: a name the config gives is never a built-in command, and the call cannot carry a config of its own", () => {
	let repo: GitFixture;
	before(async () => {
		repo = await fresh("af-git-cfg-alias-");
		repo.put("README.md", "one\n");
		repo.commit("c1");
	});
	it("with alias.log, alias.show and alias.diff set git still runs the built-in command", async () => {
		const hijack: Config = [["alias.log", "!echo ALIAS_RAN"], ["alias.show", "!echo ALIAS_RAN"], ["alias.diff", "!echo ALIAS_RAN"], ["alias.diff-tree", "!echo ALIAS_RAN"]];
		for (const line of ["git log -p -1", "git show HEAD", "git diff HEAD~0 HEAD", "git diff-tree -p HEAD"]) assert.doesNotMatch(await printed(repo, line, hijack), /ALIAS_RAN/u, line);
	});
	it("a global flag (-c, -C, --git-dir, --work-tree) is not on the git rule: such a call is exact-only", async () => {
		for (const line of ["git -c log.diffMerges=combined log -p --first-parent -1", "git -C . log -p", "git --git-dir=.git log -p", "git -c alias.x=log x -p"]) {
			assert.ok(await exactOnlyBecause(bash(line), { worktree: repo.root, git: createGitRunner() }), line);
		}
	});
});
