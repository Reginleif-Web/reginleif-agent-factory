// Two properties of worker/git-gate.ts that the mutation check of the Git gateway (docs/reports/git-gateway-mutation-checks.md) found no test for:
//  - calls on one worktree run one after the other, and a call that failed does not block the next one;
//  - every Git call of the activities goes through `guarded` (the run is verified over first), none through `exclusive` alone.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createGatedGit, createGitGate, type GitGate, type GitOps } from "../worker/git-gate.ts";
import type { Ledger } from "../worker/state.ts";

const noRuns = { byWorktree: async () => [] } as unknown as GateLedger;
type GateLedger = Ledger;
const gateOf = () => createGitGate({ ledger: noRuns, recovery: {} as never });

describe("the gate serializes the calls of one worktree", () => {
	test("a second call starts only after the first has ended, and a different worktree is not held", async () => {
		const gate = gateOf();
		const events: string[] = [];
		let release!: () => void;
		const first = gate.exclusive("/w/one", () => new Promise<void>((resolve) => { events.push("first:start"); release = () => { events.push("first:end"); resolve(); }; }));
		const second = gate.exclusive("/w/one", async () => { events.push("second:start"); });
		const other = gate.exclusive("/w/two", async () => { events.push("other:start"); });
		await other;
		assert.deepEqual(events, ["first:start", "other:start"], "the second call on the same worktree has not started while the first is running");
		release();
		await Promise.all([first, second]);
		assert.deepEqual(events, ["first:start", "other:start", "first:end", "second:start"]);
	});

	test("a call that failed does not stop the next one on the same worktree", async () => {
		const gate = gateOf();
		const failed = gate.exclusive("/w/one", async () => { throw new Error("boom"); });
		await assert.rejects(failed, /boom/u);
		assert.equal(await gate.exclusive("/w/one", async () => "ran"), "ran");
	});
});

describe("every Git call of the activities is guarded", () => {
	test("prepare, baseline, changes, commitLeftovers, publish and cleanup each take the guarded path, never the bare lock", async () => {
		const used: string[] = [];
		const gate: GitGate = {
			exclusive: async (_path, work) => { used.push("exclusive"); return work(); },
			guarded: async (_path, work) => { used.push("guarded"); return work(); },
		};
		const ledger = { byWorktree: async () => [{ repoUrl: "repo" }] } as unknown as Ledger;
		const ops = {
			worktreePathFor: () => "/w/one",
			prepare: async () => ({}), baseline: async () => ({}), changes: async () => ({}), commitLeftovers: async () => ({ committed: false, head: "h" }),
			publish: async () => ({}), cleanup: async () => ({ status: "kept" }), defaultTarget: () => "origin",
		} as unknown as GitOps;
		const git = createGatedGit(ops, gate, ledger);
		await git.prepare("repo", { key: "k", branch: "b", baseRef: "r" });
		await git.baseline("/w/one");
		await git.changes("/w/one", {} as never);
		await git.commitLeftovers("/w/one", "m");
		await git.publish("/w/one", "b");
		await git.cleanup("/w/one");
		assert.deepEqual(used, ["guarded", "guarded", "guarded", "guarded", "guarded", "guarded"]);
	});
});
