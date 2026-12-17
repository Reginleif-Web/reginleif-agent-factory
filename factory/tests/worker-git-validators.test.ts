// The input validators of worker/git/hardening.ts (a key, a branch, a remote name, a revision). Each refused form is one that would change what
// a Git command means (an option, a refspec, a range, a revision expression, a URL). A table of both sides, so weakening one rule fails a
// case (mutation check of the Git gateway, docs/reports/git-gateway-mutation-checks.md).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { GitLayerError, validateBranch, validateKey, validateRemoteName, validateRev } from "../worker/git/hardening.ts";

const badInput = (error: unknown): boolean => error instanceof GitLayerError && error.code === "BadInput";
const table = (name: string, check: (value: string) => string, good: readonly string[], bad: readonly string[]): void => {
	describe(name, () => {
		test("accepts ordinary values, unchanged", () => { for (const value of good) assert.equal(check(value), value, value); });
		for (const value of bad) test(`refuses ${JSON.stringify(value.length > 40 ? `${value.slice(0, 20)}...(${value.length})` : value)}`, () => { assert.throws(() => check(value), badInput); });
	});
};

table("validateKey", validateKey, ["task-1", "a.b", "A_b-2"], ["", "-x", "a..b", "a.", "a b", "../x", "a/b", "x".repeat(129)]);
table("validateBranch", validateBranch, ["task/one", "a.b-c_d", "x"], [
	"", "-x", "+x", ":x", "/x", "a..b", "a//b", "a/", "a.", "a.lock", "a/b.lock", "a/.hidden", "HEAD", "a b", "a~1", "a:b", "x".repeat(201),
]);
table("validateRemoteName", validateRemoteName, ["origin", "up-stream", "r1"], ["", "https://example.invalid/r.git", "-x", ".x", "a b", "ext::sh -c x", "x".repeat(65)]);
table("validateRev", validateRev, ["HEAD", "abc123", "refs/heads/x"], ["", "-x", "--upload-pack=evil", "a b", "a..b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a\0b", "x".repeat(201)]);

test("a value that is not a string is refused by the branch, remote and revision validators", () => {
	for (const check of [validateBranch, validateRemoteName, validateRev]) assert.throws(() => check(undefined as unknown as string), badInput);
});
