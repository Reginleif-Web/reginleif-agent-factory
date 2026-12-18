// The evidence of a measurement run (measure/evidence.ts): a folder per run that no later run overwrites, the in-flight dump of a watchdog,
// the record of a child that ends unasked, and the visible, faster teardown of the scratch folder. No real wait, no real process.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { OwnedDir } from "../deploy/owned.ts";
import { bounded, createChildWatch, openRunFolder, pendingWorkflowsOf, removeScratchFast, type ChildLike, type ChildState, type WorkflowServiceLike } from "../measure/evidence.ts";
import { progressPathOf } from "../measure/live/driver.ts";
import { guarded } from "../measure/program.ts";
import { makeHarness, runsById, VirtualClock, type Harness } from "./measure-live-helpers.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

class FakeChild extends EventEmitter {
	pid: number | undefined;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	constructor(pid: number) {
		super();
		this.pid = pid;
	}
	end(code: number | null, signal: NodeJS.Signals | null): void {
		this.exitCode = code;
		this.signalCode = signal;
		this.emit("exit", code, signal);
	}
}
const asChild = (child: FakeChild): ChildLike => child as unknown as ChildLike;

describe("run folder", () => {
	let scratch: OwnedDir;
	beforeEach(async () => {
		scratch = await makeScratch("measure-evidence-");
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	it("gives every run its own folder, also for two runs started in the same millisecond, and keeps what an earlier run wrote", () => {
		const at = new Date("2026-12-01T10:00:00.123Z");
		const first = openRunFolder(scratch.path, at);
		writeFileSync(first.path("executor.stderr.log"), "stalled here\n");
		const second = openRunFolder(scratch.path, at);
		assert.notEqual(first.dir, second.dir);
		assert.equal(readFileSync(first.path("executor.stderr.log"), "utf8"), "stalled here\n");
		assert.equal(existsSync(second.path("executor.stderr.log")), false);
		assert.deepEqual(readdirSync(join(scratch.path, "runs")).length, 2);
	});
});

describe("child exit record", () => {
	let scratch: OwnedDir;
	beforeEach(async () => {
		scratch = await makeScratch("measure-evidence-");
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	it("records pid, exit code, signal and time of a child that ended unasked, as a file line and a finding", () => {
		const folder = openRunFolder(scratch.path);
		const findings: string[] = [];
		const watch = createChildWatch({ folder, onFinding: (line) => findings.push(line), now: () => new Date("2026-12-01T10:05:00.000Z") });
		const child = new FakeChild(4242);
		watch.track("executor", asChild(child));
		child.end(null, "SIGKILL");
		assert.equal(findings.length, 1);
		assert.match(findings[0] as string, /child executor pid=4242 exited on its own: exit code none, signal SIGKILL, at 2026-12-01T10:05:00.000Z/u);
		const record = JSON.parse(readFileSync(folder.path("child-exits.jsonl"), "utf8").trim()) as Record<string, unknown>;
		assert.deepEqual(record, { at: "2026-12-01T10:05:00.000Z", name: "executor", pid: 4242, exitCode: null, signal: "SIGKILL", asked: false });
	});

	it("is silent about a child the harness asked to stop, and reports each child's liveness and exit code", () => {
		const folder = openRunFolder(scratch.path);
		const findings: string[] = [];
		const alive = new Set([10]);
		const watch = createChildWatch({ folder, onFinding: (line) => findings.push(line), isAlive: (pid) => alive.has(pid) });
		const runner = new FakeChild(10);
		const executor = new FakeChild(11);
		watch.track("runner", asChild(runner));
		watch.track("executor", asChild(executor));
		watch.expectExit("executor");
		executor.end(0, null);
		assert.deepEqual(findings, []);
		const states = watch.states();
		assert.deepEqual(states.map((s: ChildState) => [s.name, s.pid, s.alive, s.exitCode, s.asked]), [["runner", 10, true, null, false], ["executor", 11, false, 0, true]]);
	});
});

describe("watchdog dump of the live driver", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await makeHarness();
	});
	afterEach(async () => {
		await h.cleanup();
	});

	const dumpOf = (folder: string): Record<string, unknown> => {
		const name = readdirSync(folder).find((file) => file.startsWith("watchdog-dump-"));
		assert.ok(name !== undefined, "no watchdog dump in the run folder");
		return JSON.parse(readFileSync(join(folder, name as string), "utf8")) as Record<string, unknown>;
	};

	it("writes the case, call, elapsed time, pending ids and children to the run folder before it stops", async () => {
		h.adapter.hang.add("getStatus");
		const children: ChildState[] = [{ name: "runner", pid: 77, alive: true, exitCode: null, signal: null, exitedAt: null, asked: false }];
		const summary = await h.drive({ runs: runsById(["I1"]), inFlight: { children: () => children, pending: async () => [{ workflowId: "wf-1", activities: [{ activityId: "a-1", type: "MonitorExecution" }] }] } });
		assert.equal(summary.stoppedBy, "watchdog");
		const dump = dumpOf(summary.runFolder);
		assert.equal(dump.caseName, "I1");
		assert.equal(dump.call, "getStatus");
		assert.equal(dump.callNumber, 4); // prepareWorkspace, validateEnvironment, start, getStatus
		assert.equal(dump.elapsedMs, 360_000);
		assert.deepEqual(dump.pending, { ok: true, value: [{ workflowId: "wf-1", activities: [{ activityId: "a-1", type: "MonitorExecution" }] }] });
		assert.deepEqual(dump.children, children);
		assert.match(readFileSync(progressPathOf(h.outDir), "utf8"), /DUMP in-flight state .*watchdog-dump-4\.json/u);
	});

	it("does not hang on a pending probe that never answers: the dump says so after 10 s of clock time", async () => {
		h.adapter.hang.add("start");
		const summary = await h.drive({ runs: runsById(["I1"]), inFlight: { pending: () => new Promise<never>(() => undefined) } });
		assert.equal(summary.stoppedBy, "watchdog");
		assert.deepEqual(dumpOf(summary.runFolder).pending, { ok: false, error: "no answer within 10 s" });
	});

	it("opens a new evidence folder for every call, so a rerun cannot overwrite the dump of the earlier one", async () => {
		h.adapter.hang.add("start");
		const first = await h.drive({ runs: runsById(["I1"]) });
		const before = dumpOf(first.runFolder);
		h.adapter.hang.clear();
		const second = await h.drive({ runs: runsById(["I1"]), retryInterrupted: true });
		assert.notEqual(first.runFolder, second.runFolder);
		assert.deepEqual(dumpOf(first.runFolder), before);
	});
});

describe("watchdog dump of the program", () => {
	let scratch: OwnedDir;
	beforeEach(async () => {
		scratch = await makeScratch("measure-evidence-");
	});
	afterEach(async () => {
		await disposeScratch(scratch);
	});

	it("writes the dump before it rejects with WATCHDOG, with the case, the call number and the children", async () => {
		const folder = openRunFolder(scratch.path);
		const progress = join(scratch.path, "progress.log");
		writeFileSync(progress, "");
		const watch = createChildWatch({ folder, onFinding: () => undefined, isAlive: () => true });
		watch.track("executor", asChild(new FakeChild(555)));
		const context = { files: { progress }, progress: { phase: "machine", item: "PrepareWorkspace busy 3/20" }, evidence: { folder, watch, calls: 0, pending: async () => ["wf-prepare"] } } as unknown as Parameters<typeof guarded>[0];
		const clock = new VirtualClock();
		const stuck = new Promise<never>(() => undefined);
		const failure = guarded(context, "PrepareWorkspace sample 2", stuck, 360_000, clock.after.bind(clock)).then(() => "no", (error: unknown) => String(error));
		await clock.drive(failure);
		assert.match(await failure, /WATCHDOG: PrepareWorkspace sample 2 took longer than 360 s/u);
		const dump = JSON.parse(readFileSync(folder.path("watchdog-dump-1.json"), "utf8")) as Record<string, unknown>;
		assert.equal(dump.caseName, "machine: PrepareWorkspace busy 3/20");
		assert.equal(dump.call, "PrepareWorkspace sample 2");
		assert.deepEqual(dump.pending, { ok: true, value: ["wf-prepare"] });
		assert.deepEqual((dump.children as ChildState[]).map((c) => [c.name, c.pid, c.alive]), [["executor", 555, true]]);
	});
});

describe("pending workflows and bounded probes", () => {
	it("lists the open workflows with the activities each one waits on", async () => {
		const service: WorkflowServiceLike = {
			listOpenWorkflowExecutions: async () => ({ executions: [{ execution: { workflowId: "w1", runId: "r1" }, type: { name: "MachineOrderWorkflow" } }, { execution: { workflowId: null, runId: null } }] }),
			describeWorkflowExecution: async () => ({ pendingActivities: [{ activityId: "7", activityType: { name: "PrepareWorkspace" }, state: 1, attempt: 2 }] }),
		};
		assert.deepEqual(await pendingWorkflowsOf(service, "ns"), [{ workflowId: "w1", runId: "r1", type: "MachineOrderWorkflow", activities: [{ activityId: "7", type: "PrepareWorkspace", state: "1", attempt: 2 }] }]);
	});

	it("turns a failing probe into an error text instead of a throw", async () => {
		const clock = new VirtualClock();
		const result = await bounded(async () => { throw new Error("temporal is down"); }, 1000, clock.after.bind(clock));
		assert.deepEqual(result, { ok: false, error: "temporal is down" });
	});
});

describe("teardown of the scratch folder", () => {
	let base: OwnedDir;
	beforeEach(async () => {
		base = await makeScratch("measure-evidence-");
	});
	afterEach(async () => {
		await disposeScratch(base);
	});

	const fill = (root: string, dirs: number, perDir: number): void => {
		for (let d = 0; d < dirs; d++) {
			const dir = join(root, "worktrees", `w${d}`, "src");
			mkdirSync(dir, { recursive: true });
			for (let f = 0; f < perDir; f++) writeFileSync(join(dir, `f${f}.txt`), "x");
		}
	};

	it("says how many files go before it deletes, then removes the folder it made", async () => {
		const scratch = await OwnedDir.make(base.path, "scratch-");
		fill(scratch.path, 4, 25);
		const lines: string[] = [];
		const result = await removeScratchFast(scratch, (line) => lines.push(line.replace(scratch.path, "<scratch>")));
		assert.equal(result.removed, true);
		assert.equal(result.files, 100);
		assert.equal(existsSync(scratch.path), false);
		assert.equal(lines[0], "teardown: removing <scratch> (about 100 files)");
		assert.match(lines[1] as string, /^teardown: removed <scratch> in \d+\.\d s$/u);
	});

	it("leaves a path alone that no longer names the folder this run made", async () => {
		const scratch = await OwnedDir.make(base.path, "scratch-");
		// The folder is replaced by another one under the same name.
		assert.deepEqual(await scratch.remove(), []);
		mkdirSync(scratch.path);
		writeFileSync(join(scratch.path, "theirs.txt"), "not ours");
		const lines: string[] = [];
		const result = await removeScratchFast(scratch, (line) => lines.push(line));
		assert.equal(result.removed, false);
		assert.equal(existsSync(join(scratch.path, "theirs.txt")), true);
		assert.match(lines[0] as string, /left alone/u);
	});
});
