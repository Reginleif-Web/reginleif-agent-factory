// The one source of truth of the agent-writable config guard (worker/git/hardening.ts `configKeyAllowed`): a key is allowed only when it is
// one the factory itself writes, in the shape it writes it. A table of both sides, so each branch of the function has a case that fails
// when its check is weakened (mutation check of the Git gateway, docs/reports/git-gateway-mutation-checks.md).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { configKeyAllowed, type GitPolicy } from "../worker/git/hardening.ts";

const policy: GitPolicy = { repoRoot: "/r", remotes: { origin: "https://example.invalid/r.git", local: "C:\\repos\\r.git" }, sealRoot: "/s" };
const HASH = "0123456789abcdef0123456789abcdef01234567";

const allowed: readonly (readonly [string, string])[] = [
	["core.repositoryformatversion", "1"], ["core.filemode", "false"], ["user.name", "Factory"], ["user.email", "factory@example.invalid"], ["extensions.objectformat", "sha256"],
	["factoryworktree.task-1.owner", "12:34:-1"],
	["remote.origin.url", "https://example.invalid/r.git"], ["remote.local.url", "C:/repos/r.git"], ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
	["branch.main.factorybase", HASH], ["branch.main.factoryworktree", "1:2:3"], ["branch.main.remote", "origin"], ["branch.main.merge", "refs/heads/main"],
];

const refused: readonly (readonly [string, string, string])[] = [
	["a key without a section", "nosection", "x"],
	["a plain key the factory does not write (a program)", "core.fsmonitor", "evil"],
	["a plain key the factory does not write (hooks)", "core.hookspath", "/evil"],
	["a plain key the factory does not write (ssh)", "core.sshcommand", "evil"],
	["a section with a subsection that is a program driver", "filter.x.clean", "evil"],
	["a diff driver", "diff.x.textconv", "evil"],
	["an include", "include.path", "/evil"],
	["an empty subsection", "remote..url", "https://example.invalid/r.git"],
	["an empty branch subsection", "branch..merge", "refs/heads/main"],
	["a factory worktree key that is not owner", "factoryworktree.task-1.other", "12:34:-1"],
	["a factory worktree owner of the wrong shape", "factoryworktree.task-1.owner", "evil"],
	["a remote the worker does not know", "remote.evil.url", "https://example.invalid/r.git"],
	["a remote url other than the configured one", "remote.origin.url", "https://evil.invalid/r.git"],
	["a remote fetch refspec other than the standard one", "remote.origin.fetch", "+refs/*:refs/*"],
	["a remote pushurl", "remote.origin.pushurl", "https://evil.invalid/r.git"],
	["a remote proxy", "remote.origin.proxy", "http://evil.invalid"],
	["a branch base that is not a full hash", "branch.main.factorybase", "xyz"],
	["a branch worktree identity of the wrong shape", "branch.main.factoryworktree", "evil"],
	["a branch remote the worker does not know", "branch.main.remote", "evil"],
	["a branch merge that is not a heads ref", "branch.main.merge", "main"],
	["a branch merge with a space", "branch.main.merge", "refs/heads/a b"],
	["another branch key", "branch.main.pushremote", "origin"],
	["another branch key (rebase)", "branch.main.rebase", "true"],
];

describe("configKeyAllowed", () => {
	test("every key the factory itself writes, in its own shape, is allowed", () => {
		for (const [key, value] of allowed) assert.equal(configKeyAllowed(key, value, policy), true, `${key}=${value}`);
	});

	for (const [why, key, value] of refused) {
		test(`refuses ${why}`, () => { assert.equal(configKeyAllowed(key, value, policy), false, `${key}=${value}`); });
	}
});
