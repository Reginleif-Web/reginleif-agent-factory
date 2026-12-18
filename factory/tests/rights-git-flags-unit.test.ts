import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GIT_CONFIG_VERDICTS, REPLAY_PINS } from "../rights/git-config.ts";
import { GIT_FLAG_VERDICTS, verdictGaps, verdictOf, type GitFlagVerdicts } from "../rights/git-flags.ts";
import { gitReadProblem, newGitParsed, type GitParsed, type GitRun, type GitRunner } from "../rights/git-reads.ts";
import { SHELL_ALLOWLIST } from "../rights/grant-scope.ts";

// The verdict of every flag a wide git read may carry (rights/git-flags.ts) and what the replay does with it (rights/git-reads.ts). The rule: a
// content-reading call is wide only when the replay lists every file the real call can print, so a flag is either replayed, or proven not to
// widen the printed files, or the call is exact-only; a flag with no verdict is exact-only. The proofs against real git are in
// rights-git-flag-oracle.test.ts and rights-git-secrets-unit.test.ts; this file holds the table and the mechanism, with a fake git.
const SUBS = ["log", "show", "diff", "diff-tree"] as const;
const allowlisted = (): string[] => SUBS.flatMap((sub) => Object.keys(SHELL_ALLOWLIST.Bash.git!.subcommands![sub]!.flags));

const parsedOf = (words: readonly (string | readonly string[])[], operands: string[] = [], separatorAt: number | null = null): GitParsed => {
	const parsed = newGitParsed();
	for (const word of words) { const list = typeof word === "string" ? [word] : word; parsed.flags.push({ name: list[0]!.split("=")[0]!, words: [...list] }); }
	parsed.operands = operands;
	parsed.separatorAt = separatorAt;
	return parsed;
};
/** A git that answers every question with an empty listing and writes down what it was asked. */
const recording = (): { run: GitRunner; asked: string[][] } => {
	const asked: string[][] = [];
	return { asked, run: async (_worktree, args): Promise<GitRun> => { asked.push([...args]); return { ok: true, lines: [] }; } };
};
const names = (asked: readonly string[][]): string[] => asked.find((args) => args.includes("--raw"))!;

describe("the table of verdicts", () => {
	it("every flag the allowlist admits on log, show, diff and diff-tree has a verdict, and no verdict names a flag that is not admitted", () => {
		assert.deepEqual(verdictGaps(GIT_FLAG_VERDICTS, [...allowlisted(), "--no-commit-id"]), { unclassified: [], stale: [] });
	});
	it("every verdict carries a reason", () => {
		for (const [flag, { why }] of GIT_FLAG_VERDICTS) assert.ok(why.length > 8, flag);
	});
	it("a count (-5) is a replayed flag, like -n 5", () => assert.equal(verdictOf(GIT_FLAG_VERDICTS, "-5"), "replay"));
	it("every git configuration key that can change which files a content reader prints has a verdict with its reason, and a pinned or state verdict names its mechanism", () => {
		for (const row of GIT_CONFIG_VERDICTS) {
			assert.ok(row.keys.length > 0 && row.why.length > 40, row.keys.join(","));
			if (row.verdict === "pinned") assert.match(row.why, /REPLAY_PINS/u, row.keys.join(","));
		}
		const keys = GIT_CONFIG_VERDICTS.flatMap((row) => [...row.keys]);
		assert.equal(new Set(keys).size, keys.length, "a key has one verdict");
		for (const key of ["log.diffMerges", "diff.submodule", "diff.renames", "log.follow", "diff.external", "diff.<driver>.textconv", "core.useReplaceRefs", "log.showRoot", "alias.<name>"]) assert.ok(keys.includes(key), key);
		const pinned = (key: string): string | undefined => GIT_CONFIG_VERDICTS.find((row) => row.keys.includes(key))?.verdict;
		assert.deepEqual(["log.diffMerges", "diff.renames", "log.showRoot"].map(pinned), ["pinned", "pinned", "pinned"]);
		assert.deepEqual(["diff.submodule", "log.follow", "core.useReplaceRefs"].map(pinned), ["state", "state", "state"]);
	});
	it("the flags that widen what git prints are replayed or exact, never plain format flags", () => {
		assert.equal(verdictOf(GIT_FLAG_VERDICTS, "--full-diff"), "replay");
		for (const flag of ["-C", "--find-copies", "--follow"]) assert.equal(verdictOf(GIT_FLAG_VERDICTS, flag), "exact", flag);
		for (const flag of ["--all", "--cached", "--staged", "--merge-base", "--root", "-n", "--skip", "--grep", "--first-parent"]) assert.equal(verdictOf(GIT_FLAG_VERDICTS, flag), "replay", flag);
	});
});

describe("the replay is built from the verdicts", () => {
	it("--full-diff is asked again with the call, so the replay lists every file of the commits the pathspec matches", async () => {
		// A `log` of one pathspec is replayed with none (log.follow, rights/git-config.ts), so its pathspec is the second one of two here.
		for (const [sub, operands] of [["log", ["README.md", "src"]], ["show", ["README.md"]], ["diff-tree", ["README.md"]]] as const) {
			const { run, asked } = recording();
			assert.equal(await gitReadProblem(sub, parsedOf(["-p", "--full-diff"], [...operands], 0), "W", GIT_FLAG_VERDICTS, run), undefined, sub);
			const replay = names(asked);
			assert.ok(replay.includes("--full-diff"), `${sub}: ${replay.join(" ")}`);
			assert.deepEqual(replay.slice(-operands.length - 1), ["--", ...operands], "the pathspec stays last");
		}
	});
	it("a log of exactly one pathspec is replayed with no pathspec and no count limit, since log.follow would follow the file under earlier names", async () => {
		for (const [operands, separatorAt] of [[["README.md"], 0], [["HEAD", "README.md"], 1]] as const) {
			const { run, asked } = recording();
			await gitReadProblem("log", parsedOf(["-p", ["-n", "3"], "--all"], [...operands], separatorAt), "W", GIT_FLAG_VERDICTS, run);
			const replay = names(asked);
			assert.ok(!replay.includes("--") && !replay.includes("README.md"), replay.join(" "));
			assert.ok(!replay.includes("-n") && !replay.includes("3"), `a count limit counts commits of a pruned history: ${replay.join(" ")}`);
			assert.ok(replay.includes("--all"));
		}
		for (const [sub, operands, separatorAt] of [["show", ["HEAD", "README.md"], 1], ["diff-tree", ["HEAD", "README.md"], 1], ["diff", ["README.md"], 0]] as const) {
			const { run, asked } = recording();
			await gitReadProblem(sub, parsedOf(["-p", ["-n", "3"]], [...operands], separatorAt), "W", GIT_FLAG_VERDICTS, run);
			assert.deepEqual(names(asked).slice(-2), ["--", "README.md"], `${sub}: git follows a file only in log, so the pathspec stays`);
		}
	});
	it("the replay carries the pins of rights/git-config.ts, whatever the call, so that no configuration changes what it lists", async () => {
		for (const [sub, operands] of [["log", ["HEAD"]], ["show", ["HEAD"]], ["diff-tree", ["HEAD"]], ["diff", []]] as const) {
			const { run, asked } = recording();
			await gitReadProblem(sub, parsedOf(["-p"], [...operands]), "W", GIT_FLAG_VERDICTS, run);
			const replay = names(asked);
			const pins = [...REPLAY_PINS.format, ...REPLAY_PINS.renames, ...REPLAY_PINS.submodules, ...REPLAY_PINS.programs, ...(sub === "diff" ? [] : [...REPLAY_PINS.merges, ...REPLAY_PINS.root])];
			for (const pin of pins) assert.ok(replay.includes(pin), `${sub} lacks ${pin}: ${replay.join(" ")}`);
			assert.ok(!replay.includes("-m"), "-m follows log.diffMerges; the replay names the mode");
		}
	});
	it("a gitlink in the listing, on either side of the change, makes the call exact-only, and an unreadable record does too", async () => {
		const listed = (...words: string[]): GitRunner => async (_worktree, args): Promise<GitRun> => ({ ok: true, lines: args[0] === "for-each-ref" ? [] : words });
		const header = (oldMode: string, newMode: string): string => `:${oldMode} ${newMode} 0000000 a7d580d M`;
		for (const [oldMode, newMode] of [["160000", "160000"], ["000000", "160000"], ["160000", "000000"], ["100644", "160000"]] as const) {
			const reason = await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, listed(header(oldMode, newMode), "sub", header("100644", "100644"), "README.md"));
			assert.match(reason ?? "", /submodule sub/u, `${oldMode} ${newMode}`);
		}
		assert.equal(await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, listed(header("100644", "100644"), "README.md")), undefined);
		// The word after a header is its path, whatever it looks like: a file named like a header cannot hide the next record.
		assert.match(await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, listed(header("100644", "100644"), header("100644", "100644"), header("160000", "160000"), "sub")) ?? "", /submodule sub/u);
		assert.match(await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, listed(":not a record", "README.md")) ?? "", /not a file record/u);
	});
	it("a replaced object makes a content reader exact-only, asked only when nothing else refused the call", async () => {
		const asked: string[][] = [];
		const run: GitRunner = async (_worktree, args): Promise<GitRun> => { asked.push([...args]); return { ok: true, lines: args[0] === "for-each-ref" ? ["refs/replace/abc"] : ["src/a.ts"] }; };
		assert.match(await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, run) ?? "", /replaces objects/u);
		asked.length = 0;
		const secret: GitRunner = async (_worktree, args): Promise<GitRun> => { asked.push([...args]); return { ok: true, lines: ["config/.env"] }; };
		assert.match(await gitReadProblem("diff", parsedOf(["-p"], []), "W", GIT_FLAG_VERDICTS, secret) ?? "", /\.env, a secret by name/u);
		assert.equal(asked.some((args) => args[0] === "for-each-ref"), false);
	});
	it("a flag that is not replayed is left out of the asking: only what chooses the files goes on", async () => {
		const { run, asked } = recording();
		await gitReadProblem("log", parsedOf(["-p", ["-U", "9"], "--word-diff", "-w", "--stat", "--color", "-M", ["-S", "x"], "--pickaxe-all", "--diff-filter=A", "--oneline", ["-n", "3"], "--all", "--full-diff"]), "W", GIT_FLAG_VERDICTS, run);
		const replay = names(asked);
		for (const left of ["-p", "-U", "9", "--word-diff", "-w", "--stat", "--color", "-M", "-S", "x", "--pickaxe-all", "--diff-filter=A", "--oneline"]) assert.ok(!replay.includes(left), `${left} in ${replay.join(" ")}`);
		for (const kept of ["-n", "3", "--all", "--full-diff"]) assert.ok(replay.includes(kept), `${kept} in ${replay.join(" ")}`);
	});
	it("a flag the replay cannot follow makes a content reader exact-only, and no names are asked", async () => {
		for (const [sub, flag] of [["diff", "-C"], ["diff", "--find-copies"], ["show", "-C"], ["log", "--follow"]] as const) {
			const { run, asked } = recording();
			const reason = await gitReadProblem(sub, parsedOf(["-p", flag]), "W", GIT_FLAG_VERDICTS, run);
			assert.ok(reason?.includes(flag), `${sub} ${flag}: ${reason}`);
			assert.equal(asked.find((args) => args.includes("--name-only")), undefined);
		}
	});
	it("the same flags on a call that prints names only stay wide: no content is printed, so nothing is asked", async () => {
		for (const [sub, flags] of [["diff", ["--stat", "-C", "-C"]], ["log", ["--name-only", "--follow"]], ["show", ["--name-status", "--full-diff"]]] as const) {
			const { run, asked } = recording();
			assert.equal(await gitReadProblem(sub, parsedOf(flags.map((flag) => flag)), "W", GIT_FLAG_VERDICTS, run), undefined, `${sub} ${flags.join(" ")}`);
			assert.deepEqual(asked, []);
		}
	});
	it("a flag with no verdict is exact-only, in a call that prints a patch and in one that does not, and nothing is asked", async () => {
		const sparse: GitFlagVerdicts = new Map([["-p", { verdict: "patch", why: "a patch" }], ["--stat", { verdict: "names-format", why: "names" }]]);
		for (const [sub, flags] of [["log", ["-p", "--mystery"]], ["diff", ["--stat", "--mystery"]], ["show", ["--mystery"]], ["diff-tree", ["--stat", "-x"]]] as const) {
			const { run, asked } = recording();
			const reason = await gitReadProblem(sub, parsedOf(flags.map((flag) => flag)), "W", sparse, run);
			assert.ok(reason?.includes(flags[flags.length - 1]!), `${sub} ${flags.join(" ")}: ${reason}`);
			assert.deepEqual(asked, []);
		}
	});
	it("a flag becomes replayed only by its verdict: with the verdict `names` the same word is not passed on", async () => {
		const asFormat: GitFlagVerdicts = new Map([["-p", { verdict: "patch", why: "a patch" }], ["--full-diff", { verdict: "names", why: "claimed format-only" }]]);
		const { run, asked } = recording();
		await gitReadProblem("log", parsedOf(["-p", "--full-diff"]), "W", asFormat, run);
		assert.ok(!names(asked).includes("--full-diff"));
	});
});
