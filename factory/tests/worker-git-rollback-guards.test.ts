// The two limits of a rollback's worktree removal that worker-git-rollback.test.ts does not reach (mutation check of the Git gateway,
// docs/reports/git-gateway-mutation-checks.md): the folder that holds the worktrees is not itself removable, and neither is a path that
// the platform cannot express relative to it (another drive). Both are refused before Git is asked anything.
import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, test } from "node:test";

import { GitLayerError, runRollbackGit, type GitPolicy } from "../worker/git/hardening.ts";

const within = path.resolve("worktrees-root", "tasks");
const opts = { cwd: within, policy: { repoRoot: path.resolve("repo"), remotes: {}, sealRoot: path.resolve("seal") } satisfies GitPolicy };
const escapes = async (target: string): Promise<void> => {
	await assert.rejects(runRollbackGit({ kind: "remove-worktree", path: target, within }, opts), (error: unknown) => error instanceof GitLayerError && error.code === "PathEscape", target);
};

describe("a rollback removes only a worktree strictly inside the worktrees root", () => {
	test("the root itself, its parent and a sibling are refused", async () => {
		await escapes(within);
		await escapes(path.dirname(within));
		await escapes(path.join(path.dirname(within), "sibling"));
	});

	// Only Windows has a path with no relative form to another path (a different drive); on other systems the case cannot arise.
	test("a path on another drive is refused", { skip: process.platform !== "win32" && "paths on other platforms always share a root" }, async () => {
		const otherDrive = path.parse(within).root.toUpperCase().startsWith("Z:") ? "Y:\\x" : "Z:\\x";
		await escapes(otherDrive);
	});
});
