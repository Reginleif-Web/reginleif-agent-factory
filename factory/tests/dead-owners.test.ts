import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { OwnedDir } from "../deploy/owned.ts";
import { currentOwner, ownerAlive, ownerLabel, START_TOLERANCE_MS, sweepDeadOwners, worktreeKey, type Listed, type SweepDeps } from "./dead-owners.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const MINE = worktreeKey("E:/a/this-worktree");
const OTHER = worktreeKey("E:/b/another-worktree");
const T0 = 1_800_000_000_000; // a made-up creation time of the owner processes

interface Recorded {
	removedRuns: string[];
	secrets: Array<[string, string]>;
}

// `alive` lists the processes that exist, as pid -> creation time (what the operating system would report).
const deps = (listed: Listed[], alive: Record<number, number>, recorded: Recorded, overrides: Partial<SweepDeps> = {}): SweepDeps => ({
	ownPid: 100,
	ownStartMs: T0,
	alive: async (pid, startMs) => ownerAlive(pid, startMs, { exists: (p) => p in alive, startOf: async (p) => alive[p] }),
	list: async () => listed,
	removeRun: async (runId) => void recorded.removedRuns.push(runId),
	removeSecrets: async (path, token) => void recorded.secrets.push([path, token]),
	...overrides,
});

const item = (runId: string, owner: string, secrets = ""): Listed => ({ runId, owner, secrets });
const fresh = (): Recorded => ({ removedRuns: [], secrets: [] });

describe("sweepDeadOwners", () => {
	it("removes the stack of a dead owner, with its secrets directory", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0), "1:2:3@E:/tmp/af-test-secrets-x"), item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0), "1:2:3@E:/tmp/af-test-secrets-x")];
		const result = await sweepDeadOwners(deps(listed, {}, recorded));
		assert.deepEqual(result.swept, ["aaaaaaaaaaaa"]);
		assert.deepEqual(recorded.removedRuns, ["aaaaaaaaaaaa"]);
		assert.deepEqual(recorded.secrets, [["E:/tmp/af-test-secrets-x", "1:2:3"]]);
	});

	it("removes the stack of a dead owner of ANOTHER worktree: a run that died there is not waiting for a next run there", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(OTHER, 7, T0), "1:2:3@E:/other")];
		const result = await sweepDeadOwners(deps(listed, {}, recorded));
		assert.deepEqual(result.swept, ["aaaaaaaaaaaa"]);
		assert.deepEqual(recorded.secrets, [["E:/other", "1:2:3"]]);
	});

	it("keeps a stack whose owner is alive (any worktree), and the stack of this very process", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0)), item("bbbbbbbbbbbb", ownerLabel(MINE, 100, T0)), item("cccccccccccc", ownerLabel(OTHER, 8, T0))];
		const result = await sweepDeadOwners(deps(listed, { 7: T0, 8: T0 + 40 }, recorded));
		assert.deepEqual(result.kept.sort(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]);
		assert.deepEqual(recorded.removedRuns, []);
	});

	it("removes a stack labelled with this process's pid but another creation time (a dead owner whose pid this process got)", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 100, T0 - 3_600_000)), item("bbbbbbbbbbbb", ownerLabel(MINE, 100, T0))];
		const result = await sweepDeadOwners(deps(listed, {}, recorded));
		assert.deepEqual(result, { swept: ["aaaaaaaaaaaa"], kept: ["bbbbbbbbbbbb"] });
	});

	it("removes a stack whose owner pid was reused by another process (different creation time), keeps it for the same process", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0)), item("bbbbbbbbbbbb", ownerLabel(MINE, 8, T0))];
		const result = await sweepDeadOwners(deps(listed, { 7: T0 + START_TOLERANCE_MS + 1, 8: T0 + START_TOLERANCE_MS }, recorded));
		assert.deepEqual(result.swept, ["aaaaaaaaaaaa"]);
		assert.deepEqual(result.kept, ["bbbbbbbbbbbb"]);
	});

	it("keeps a stack whose owner's creation time cannot be read, and one labelled without a creation time while its pid lives", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0)), item("bbbbbbbbbbbb", ownerLabel(MINE, 8))];
		const unreadable = deps(listed, { 7: T0, 8: 0 }, recorded, { alive: async (pid, startMs) => ownerAlive(pid, startMs, { exists: () => true, startOf: async () => undefined }) });
		const result = await sweepDeadOwners(unreadable);
		assert.deepEqual(result.kept.sort(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		assert.deepEqual(recorded.removedRuns, []);
		assert.deepEqual((await sweepDeadOwners(deps([item("cccccccccccc", ownerLabel(MINE, 9))], {}, recorded))).swept, ["cccccccccccc"], "no creation time, pid gone");
	});

	it("never touches an unlabelled stack, a malformed owner or objects that disagree", async () => {
		const recorded = fresh();
		const listed = [
			item("bbbbbbbbbbbb", ""),
			item("cccccccccccc", "not-an-owner"),
			item("dddddddddddd", ownerLabel(MINE, 7, T0)),
			item("dddddddddddd", ownerLabel(MINE, 8, T0)),
		];
		const result = await sweepDeadOwners(deps(listed, {}, recorded));
		assert.deepEqual(result, { swept: [], kept: [] });
		assert.deepEqual(recorded, { removedRuns: [], secrets: [] });
	});

	it("a removal that fails because another sweep already removed the run is not a failure", async () => {
		const recorded = fresh();
		let present = true;
		const listed = (): Listed[] => (present ? [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0))] : []);
		const racing = deps([], {}, recorded, {
			list: async () => listed(),
			removeRun: async () => {
				present = false;
				throw new Error("No such container");
			},
		});
		assert.deepEqual((await sweepDeadOwners(racing)).swept, ["aaaaaaaaaaaa"]);
	});

	it("reports a failed removal after trying every stack, and leaves that stack's secrets for the next try", async () => {
		const recorded = fresh();
		const listed = [item("aaaaaaaaaaaa", ownerLabel(MINE, 7, T0), "1:2:3@E:/a"), item("bbbbbbbbbbbb", ownerLabel(MINE, 8, T0), "4:5:6@E:/b")];
		const failing = deps(listed, {}, recorded, {
			removeRun: async (runId) => {
				recorded.removedRuns.push(runId);
				if (runId === "aaaaaaaaaaaa") throw new Error("docker said no");
			},
		});
		await assert.rejects(sweepDeadOwners(failing), /aaaaaaaaaaaa: docker said no/);
		assert.deepEqual(recorded.removedRuns, ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		assert.deepEqual(recorded.secrets, [["E:/b", "4:5:6"]]);
	});
});

describe("owner label of a real process", () => {
	it("carries the creation time of this process, and the operating system agrees with it", async () => {
		const owner = currentOwner();
		const match = /^[0-9a-f]{12}:(\d+):(\d+)$/.exec(owner);
		assert.ok(match, owner);
		assert.equal(Number(match[1]), process.pid);
		// ownerAlive with the real probes: this process is alive under its own label, and not under a label with another start.
		assert.equal(await ownerAlive(process.pid, Number(match[2])), true);
		assert.equal(await ownerAlive(process.pid, Number(match[2]) - 3_600_000), false, "same pid, another creation time: a reused pid");
	});
});

describe("secrets directory identity", () => {
	it("is reclaimed by a later process only under the identity recorded at creation", async () => {
		const dir = await makeScratch("af-test-owned-");
		let imposter: OwnedDir | undefined;
		try {
			await writeFile(join(dir.path, "file"), "x");
			assert.equal(OwnedDir.tokenOf(dir.path), dir.token);
			const same = await OwnedDir.reclaim(dir.path, dir.token);
			assert.ok(same);
			assert.equal(await OwnedDir.reclaim(dir.path, "1:2:3"), undefined, "another identity");
			assert.equal(await OwnedDir.reclaim(dir.path, "garbage"), undefined, "malformed token");
			imposter = await makeScratch("af-test-owned-");
			assert.equal(await OwnedDir.reclaim(imposter.path, dir.token), undefined, "another directory under the recorded token");
			assert.equal(OwnedDir.tokenOf(join(dir.path, "nope")), undefined);
		} finally {
			await disposeScratch(imposter);
			await disposeScratch(dir);
		}
		await assert.rejects(access(dir.path));
	});
});
