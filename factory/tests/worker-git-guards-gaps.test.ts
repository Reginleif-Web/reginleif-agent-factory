// Guards of worker/git/hardening.ts that the mutation check of the Git gateway (docs/reports/git-gateway-mutation-checks.md) found no test
// for. Each case fails when its guard is broken; none starts a Git process that could succeed (the policy points at folders that do not exist,
// so a refusal that did not happen shows as another error).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { assertAllowedGit, GitLayerError, hardenedEnv, runGit, runRemoteGit, type GitPolicy } from "../worker/git/hardening.ts";

const policy: GitPolicy = { repoRoot: "/no/such/repo", remotes: {}, sealRoot: "/no/such/seal" };
const refusal = async (call: () => Promise<unknown>): Promise<GitLayerError> => {
	try { await call(); } catch (error) { assert.ok(error instanceof GitLayerError, String(error)); return error; }
	throw new assert.AssertionError({ message: "the call was not refused" });
};

describe("hardenedEnv gives no program a way to ask a person", () => {
	test("GIT_ASKPASS and SSH_ASKPASS are empty whatever the base environment names", () => {
		const env = hardenedEnv(null, { GIT_ASKPASS: "/evil/askpass", SSH_ASKPASS: "/evil/askpass", PATH: "/bin" });
		assert.equal(env.GIT_ASKPASS, "");
		assert.equal(env.SSH_ASKPASS, "");
	});
});

describe("assertAllowedGit", () => {
	const refused: readonly (readonly string[])[] = [
		["reset", "--hard", "HEAD~1"], ["reset", "--merge"], ["reset", "--keep", "HEAD~1"],
		["branch", "-d", "x"], ["branch", "-D", "x"], ["branch", "--delete", "x"], ["branch", "-M", "x"], ["branch", "--force", "x", "HEAD"],
		["update-ref", "-d", "refs/heads/x"], ["clean", "-fd"],
		["push", "origin", "--force"], ["push", "origin", "--force-with-lease"], ["push", "origin", "--force-with-lease=main:abc"], ["push", "origin", "--force-if-includes"],
		["push", "origin", "--mirror"], ["push", "origin", "--delete", "x"], ["push", "origin", "--prune"], ["push", "-f", "origin"], ["push", "-uf", "origin"],
		["push", "origin", "+abc:refs/heads/x"], ["push", "origin", ":refs/heads/x"], ["push", "origin", "abc:+refs/heads/x"],
		["worktree", "remove", "--force", "w"], ["worktree", "remove", "-f", "w"], ["worktree", "remove", "-ff", "w"],
	];
	const allowed: readonly (readonly string[])[] = [
		["reset", "--soft", "HEAD~1"], ["branch", "feature"], ["update-ref", "refs/heads/x", "abc"], ["push", "origin", "abc:refs/heads/x"],
		["worktree", "remove", "w"], ["worktree", "add", "w"], ["status"],
	];

	test("every form that discards work, deletes a ref or forces a push is refused", () => {
		for (const args of refused) assert.throws(() => assertAllowedGit(args), (error) => error instanceof GitLayerError && error.code === "ForbiddenGitOperation", args.join(" "));
	});

	test("the ordinary forms of the same commands are not refused", () => {
		for (const args of allowed) assert.doesNotThrow(() => assertAllowedGit(args), args.join(" "));
	});
});

describe("calls that reach a remote never run under the repository's config", () => {
	test("runGit refuses every network subcommand before it looks at the repository", async () => {
		for (const sub of ["push", "ls-remote", "fetch", "pull", "clone", "send-pack", "fetch-pack", "submodule"]) {
			const error = await refusal(() => runGit([sub, "origin"], { cwd: "/no/such/worktree", policy }));
			assert.equal(error.code, "ForbiddenGitOperation", sub);
		}
	});

	test("runRemoteGit runs only push and ls-remote", async () => {
		for (const sub of ["fetch", "pull", "status", "config"]) {
			const error = await refusal(() => runRemoteGit([sub, "x"], { policy }));
			assert.equal(error.code, "ForbiddenGitOperation", sub);
			assert.match(error.message, /not a remote call/u, sub);
		}
	});
});

describe("a NUL byte in an argument is refused before any process starts", () => {
	test("runGit", async () => {
		const error = await refusal(() => runGit(["status", "a\0b"], { cwd: "/no/such/worktree", policy }));
		assert.equal(error.code, "BadInput");
		assert.match(error.message, /NUL/u);
	});

	test("runRemoteGit", async () => {
		const error = await refusal(() => runRemoteGit(["ls-remote", "https://example.invalid/r\0.git"], { policy }));
		assert.equal(error.code, "BadInput");
		assert.match(error.message, /NUL/u);
	});
});
