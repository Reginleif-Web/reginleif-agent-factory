import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { after, before, describe, it } from "node:test";
import { execFileHidden } from "../process-hygiene/hidden-process.ts";
import { createGitRunner, limiter, type GitRunner } from "../rights/git-reads.ts";
import { exactOnlyBecause, SHELL_ALLOWLIST, type PathBound } from "../rights/grant-scope.ts";
import type { Right } from "../rights/check.ts";
import { makeGitFixture, type GitFixture } from "./git-fixture.ts";

// The principle of a wide git read (governance.md "The width of a grant"): a content-reading call is wide only if the replay of it (the same call
// asked for names only, rights/git-reads.ts) lists every file whose content the real call can print. Real git is the oracle here: every flag the
// allowlist admits on `log`, `show`, `diff` and `diff-tree` is put on calls whose replay is faithful for the plain call, and whenever the rights
// check calls the result wide, the real call must not print the canary of the tracked `.env`. A flag that widens what git prints and that the
// replay does not follow (`--full-diff`, a repeated `-C`) fails here, and so does a flag added to the allowlist without an example below.
const CANARY = "canary-oracle";
// The secret file shares twenty ordinary lines with copy.txt (so that git sees a copy) and holds the canary in one line of its own.
const SHARED = Array.from({ length: 20 }, (_, index) => `SHARED_SETTING_NUMBER_${index}=ordinary-value`).join("\n") + "\n";
const SECRET = `${SHARED}API_KEY=${CANARY}\n`;
const bash = (command: string): Right => ({ action: "tool", target: "Bash", conditions: { tool_input: { command } } });

/** One example of each flag of the allowlist, as it is written on a call (a value goes with its flag). */
const EXAMPLE: Record<string, string> = {
	"--all": "--all", "--branches": "--branches", "--tags": "--tags", "--remotes": "--remotes", "--first-parent": "--first-parent", "--merges": "--merges", "--no-merges": "--no-merges",
	"--reverse": "--reverse", "--date-order": "--date-order", "--topo-order": "--topo-order", "--author-date-order": "--author-date-order", "--boundary": "--boundary",
	"--left-right": "--left-right", "--cherry-pick": "--cherry-pick", "--cherry-mark": "--cherry-mark", "--ancestry-path": "--ancestry-path", "--full-history": "--full-history",
	"--simplify-by-decoration": "--simplify-by-decoration", "--no-walk": "--no-walk", "--parents": "--parents", "--children": "--children", "-n": "-n 9", "--max-count": "--max-count=9", "--skip": "--skip=0",
	"--since": "--since=2000-01-01", "--until": "--until=2100-01-01", "--after": "--after=2000-01-01", "--before": "--before=2100-01-01", "--author": "--author=t",
	"--committer": "--committer=t", "--grep": "--grep=c", "--all-match": "--all-match", "--invert-grep": "--invert-grep", "-i": "-i", "--regexp-ignore-case": "--regexp-ignore-case",
	"-E": "-E", "--extended-regexp": "--extended-regexp", "-F": "-F", "--fixed-strings": "--fixed-strings", "--max-parents": "--max-parents=2", "--min-parents": "--min-parents=0",
	"-p": "-p", "-u": "-u", "--patch": "--patch", "--no-patch": "--no-patch", "-s": "-s", "--raw": "--raw", "--stat": "--stat", "--shortstat": "--shortstat", "--numstat": "--numstat",
	"--dirstat": "--dirstat", "--compact-summary": "--compact-summary", "--summary": "--summary", "--name-only": "--name-only", "--name-status": "--name-status",
	"--patch-with-stat": "--patch-with-stat", "--patch-with-raw": "--patch-with-raw", "-z": "-z", "--color": "--color", "--no-color": "--no-color", "--word-diff": "--word-diff",
	"--color-words": "--color-words", "--color-moved": "--color-moved", "--no-renames": "--no-renames", "-M": "-M", "--find-renames": "--find-renames", "-C": "-C -C", "--find-copies": "--find-copies --find-copies",
	"-B": "-B", "--break-rewrites": "--break-rewrites", "-D": "-D", "--irreversible-delete": "--irreversible-delete", "-l": "-l 5", "-U": "-U1000", "--unified": "--unified=1000",
	"--minimal": "--minimal", "--patience": "--patience", "--histogram": "--histogram", "--diff-algorithm": "--diff-algorithm=myers", "--indent-heuristic": "--indent-heuristic",
	"--no-indent-heuristic": "--no-indent-heuristic", "-w": "-w", "--ignore-all-space": "--ignore-all-space", "-b": "-b", "--ignore-space-change": "--ignore-space-change",
	"--ignore-space-at-eol": "--ignore-space-at-eol", "--ignore-blank-lines": "--ignore-blank-lines", "--ignore-cr-at-eol": "--ignore-cr-at-eol", "--ignore-submodules": "--ignore-submodules",
	"--no-ext-diff": "--no-ext-diff", "--no-textconv": "--no-textconv", "--abbrev": "--abbrev=9", "--full-index": "--full-index", "--binary": "--binary", "--no-prefix": "--no-prefix",
	"--src-prefix": "--src-prefix=x/", "--dst-prefix": "--dst-prefix=y/", "--relative": "--relative", "--exit-code": "--exit-code", "--quiet": "--quiet", "--check": "--check",
	"--diff-filter": "--diff-filter=AM", "-S": "-S canary", "-G": "-G canary", "--pickaxe-all": "-S canary --pickaxe-all", "--pickaxe-regex": "-S canary --pickaxe-regex", "-R": "-R", "-a": "-a",
	"--text": "--text", "-W": "-W", "--function-context": "--function-context", "--inter-hunk-context": "--inter-hunk-context=1000", "--cached": "--cached", "--staged": "--staged",
	"--merge-base": "--merge-base", "--oneline": "--oneline", "--graph": "--graph", "--decorate": "--decorate", "--no-decorate": "--no-decorate", "--abbrev-commit": "--abbrev-commit",
	"--no-abbrev-commit": "--no-abbrev-commit", "--format": "--format=%H", "--pretty": "--pretty=short", "--date": "--date=iso", "--relative-date": "--relative-date", "--source": "--source",
	"--log-size": "--log-size", "--use-mailmap": "--use-mailmap", "--no-mailmap": "--no-mailmap", "--mailmap": "--mailmap", "--no-notes": "--no-notes", "-m": "-m", "-c": "-c", "--cc": "--cc",
	"--combined-all-paths": "--combined-all-paths", "--root": "--root", "--follow": "--follow", "-t": "-t", "-r": "-r", "--full-diff": "--full-diff", "--no-commit-id": "--no-commit-id",
};

// The history (tags c1, c2, c3 and the merge m): c2 changes README.md and adds the tracked `.env`; c3 adds copy.txt, a copy of `.env` (which stays
// as it is); m merges a side branch. Each call below is faithful for the plain call: its replay lists no `.env`, while a flag can make git print it.
// One call per subcommand and per trap (a commit that touches the pathspec and adds `.env`; a copy of an unchanged `.env`); each real git is a
// process, so the set is kept to what reaches both traps in every subcommand that admits the flag.
const TEMPLATES: readonly { sub: string; line: (flag: string) => string }[] = [
	// Two pathspecs (git does not follow them, so the pathspec keeps the walk to the commits that touch them: c2 is in it, and with --full-diff its .env)
	// and one pathspec over a range that holds no secret (a log of one pathspec is replayed for the whole walk: rights/git-config.ts, log.follow).
	{ sub: "log", line: (flag) => `git log -p ${flag} -- README.md src/lib.c` },
	{ sub: "log", line: (flag) => `git log -p ${flag} c2..c3 -- README.md` },
	{ sub: "diff", line: (flag) => `git diff ${flag} c2 c3` },
	{ sub: "show", line: (flag) => `git show ${flag} c2 -- README.md` },
	{ sub: "diff-tree", line: (flag) => `git diff-tree -p ${flag} c3` },
];

// A flag that needs a call of its own (the call of the templates is an error with it, so it is exact for no reason of the replay's).
const OWN_CALLS: Record<string, readonly string[]> = {
	"--cached": ["git diff --cached", "git diff --cached -- README.md"], "--staged": ["git diff --staged"],
	"--ancestry-path": ["git log -p --ancestry-path c1..c3 -- README.md"],
};

const allowedOn = (sub: string): ReadonlySet<string> => new Set(Object.keys(SHELL_ALLOWLIST.Bash.git!.subcommands![sub]!.flags));
const gate = limiter(Math.max(1, availableParallelism() - 1));

let fixture: GitFixture, bound: PathBound;
/** The replay and its revision checks of one repository that does not change are asked once each. */
const cached = (inner: GitRunner): GitRunner => {
	const answers = new Map<string, ReturnType<GitRunner>>();
	return (worktree, args) => {
		const key = JSON.stringify([worktree, args]);
		let answer = answers.get(key);
		if (answer === undefined) { answer = inner(worktree, args); answers.set(key, answer); }
		return answer;
	};
};
const printed = (args: readonly string[]): Promise<string> => gate(() => new Promise<string>((resolve) => {
	execFileHidden("git", ["-c", "core.pager=cat", "--no-pager", ...args], { cwd: fixture.root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => resolve(String(stdout ?? "")));
}));

before(async () => {
	fixture = await makeGitFixture("af-git-oracle-");
	fixture.put("README.md", "one\n");
	fixture.put("src/lib.c", "int f(void)\n{\n  return 1;\n}\n");
	fixture.commit("c1");
	fixture.git("tag", "c1");
	fixture.git("checkout", "-q", "-b", "side");
	fixture.put("side.txt", "side\n");
	fixture.commit("side");
	fixture.git("checkout", "-q", "main");
	fixture.put("README.md", "one\ntwo\n");
	fixture.put(".env", SECRET);
	fixture.commit("c2");
	fixture.git("tag", "c2");
	fixture.put("copy.txt", `${SHARED}public note\n`);
	fixture.commit("c3");
	fixture.git("tag", "c3");
	fixture.git("merge", "--no-ff", "-q", "side", "-m", "m");
	fixture.git("tag", "m");
	bound = { worktree: fixture.root, git: cached(createGitRunner()) };
});
after(async () => { await fixture?.dispose(); });

describe("the premises: with real git these calls print the tracked .env although their plain form does not", () => {
	it("--full-diff prints every file of a commit that touches the pathspec, in log, show, diff and diff-tree", async () => {
		for (const args of [["log", "-p", "--full-diff", "--", "README.md"], ["show", "--full-diff", "c2", "--", "README.md"], ["diff", "--full-diff", "c1", "c2", "--", "README.md"], ["diff-tree", "-p", "--full-diff", "c2", "--", "README.md"]]) {
			assert.match(await printed(args), /canary-oracle/u, args.join(" "));
		}
		assert.doesNotMatch(await printed(["log", "-p", "--", "README.md"]), /canary-oracle/u);
	});
	it("a repeated -C prints the unchanged .env as the source of a copy", async () => {
		for (const args of [["diff", "-C", "-C", "c2", "c3"], ["diff", "--find-copies", "--find-copies", "c2", "c3"], ["show", "-C", "-C", "c3"], ["log", "-p", "-C", "-C", "c2..c3"], ["diff-tree", "-p", "-C", "-C", "c3"]]) {
			assert.match(await printed(args), /copy from \.env/u, args.join(" "));
		}
		assert.doesNotMatch(await printed(["diff", "c2", "c3"]), /canary-oracle/u);
	});
});

describe("every flag of the allowlist is classified by an example here", () => {
	it("the examples are exactly the flags log, show, diff and diff-tree admit", () => {
		const admitted = new Set(["log", "show", "diff", "diff-tree"].flatMap((sub) => [...allowedOn(sub)]));
		assert.deepEqual([...admitted].filter((name) => EXAMPLE[name] === undefined), [], "a flag of the allowlist with no example: add one, and a verdict in rights/git-flags.ts");
		assert.deepEqual(Object.keys(EXAMPLE).filter((name) => !admitted.has(name)), [], "an example of a flag that is not on the allowlist");
	});
});

describe("a wide call never prints what the replay did not list", () => {
	const flags = Object.keys(EXAMPLE);
	const results = new Map<string, { wide: string[]; leaks: string[]; exact: number }>();
	before(async () => {
		const jobs: Promise<void>[] = [];
		for (const flag of flags) {
			const entry = { wide: [] as string[], leaks: [] as string[], exact: 0 };
			results.set(flag, entry);
			const lines = TEMPLATES.filter((template) => allowedOn(template.sub).has(flag)).map((template) => template.line(EXAMPLE[flag]!));
			lines.push(...(OWN_CALLS[flag] ?? []));
			for (const line of lines) {
				jobs.push((async () => {
					if (await exactOnlyBecause(bash(line), bound) !== undefined) { entry.exact += 1; return; }
					entry.wide.push(line);
					if (new RegExp(CANARY, "u").test(await printed(line.split(" ").slice(1)))) entry.leaks.push(line);
				})());
			}
		}
		await Promise.all(jobs);
	});
	for (const flag of Object.keys(EXAMPLE)) {
		it(`${flag}: no call that stays wide prints the secret`, () => {
			const entry = results.get(flag)!;
			assert.deepEqual(entry.leaks, [], `${flag}: wide, and git prints the canary`);
		});
	}
	it("a flag that is not exact-only everywhere is wide somewhere, so the check above is not vacuous", () => {
		const neverWide = flags.filter((flag) => results.get(flag)!.wide.length === 0).sort();
		assert.deepEqual(neverWide, ["--follow", "-C", "--find-copies"].sort());
	});
});
