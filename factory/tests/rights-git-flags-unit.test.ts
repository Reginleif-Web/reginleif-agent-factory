import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
const names = (asked: readonly string[][]): string[] => asked.find((args) => args.includes("--name-only"))!;

describe("the table of verdicts", () => {
	it("every flag the allowlist admits on log, show, diff and diff-tree has a verdict, and no verdict names a flag that is not admitted", () => {
		assert.deepEqual(verdictGaps(GIT_FLAG_VERDICTS, [...allowlisted(), "--no-commit-id"]), { unclassified: [], stale: [] });
	});
	it("every verdict carries a reason", () => {
		for (const [flag, { why }] of GIT_FLAG_VERDICTS) assert.ok(why.length > 8, flag);
	});
	it("a count (-5) is a replayed flag, like -n 5", () => assert.equal(verdictOf(GIT_FLAG_VERDICTS, "-5"), "replay"));
	it("the flags that widen what git prints are replayed or exact, never plain format flags", () => {
		assert.equal(verdictOf(GIT_FLAG_VERDICTS, "--full-diff"), "replay");
		for (const flag of ["-C", "--find-copies", "--follow"]) assert.equal(verdictOf(GIT_FLAG_VERDICTS, flag), "exact", flag);
		for (const flag of ["--all", "--cached", "--staged", "--merge-base", "--root", "-n", "--skip", "--grep", "--first-parent"]) assert.equal(verdictOf(GIT_FLAG_VERDICTS, flag), "replay", flag);
	});
});

describe("the replay is built from the verdicts", () => {
	it("--full-diff is asked again with the call, so the replay lists every file of the commits the pathspec matches", async () => {
		for (const sub of ["log", "show", "diff-tree"]) {
			const { run, asked } = recording();
			assert.equal(await gitReadProblem(sub, parsedOf(["-p", "--full-diff"], ["README.md"], 0), "W", GIT_FLAG_VERDICTS, run), undefined, sub);
			const replay = names(asked);
			assert.ok(replay.includes("--full-diff"), `${sub}: ${replay.join(" ")}`);
			assert.deepEqual(replay.slice(-2), ["--", "README.md"], "the pathspec stays last");
		}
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
