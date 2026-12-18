// The rule of package 3: the worker calls Git in a task's worktree only after the run's process unit is killed and that is
// verified. Over fake process tables and fake Git, so every state of a run can be set up exactly; the real-process side is in
// worker-recovery-f7-f8.test.ts. Also: the rule is structural (no activity can reach the raw Git).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import type { RunnerLauncher } from "../adapters/runner-boundary.ts";
import { writeFileAtomic } from "../deploy/owned-write.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import type { ProcessControl } from "../runner/identity.ts";
import { createGatedGit, createGitGate, GitGateRefused } from "../worker/git-gate.ts";
import { openExecutionStore } from "../worker/runner-wiring.ts";
import { createLedger, type WorktreeEntry } from "../worker/state.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { FakeTable } from "./runner-harness.ts";
import { FakeGit } from "./worker-helpers.ts";

const RUNNER = { pid: 100, created: "runner-created" };
const LEADER = { pid: 200, created: "leader-created" };

interface Gate {
	readonly table: FakeTable;
	readonly events: string[];
	readonly folderOf: (id: string) => ExecutionFolder;
	readonly gate: ReturnType<typeof createGitGate>;
	readonly git: ReturnType<typeof createGatedGit>;
	readonly ledger: ReturnType<typeof createLedger>;
	readonly fakeGit: FakeGit;
	readonly setProbe: (value: { launchId: string; alive: boolean } | null | "throws") => void;
	readonly register: (id: string, worktree?: string) => Promise<WorktreeEntry>;
	killRemoves: boolean;
	/** After a kill, the next this many reads of the process table cannot be answered (the process is still going down). */
	unreadableAfterKill: number;
	dispose(): Promise<void>;
}

async function gateWorld(): Promise<Gate> {
	const root = await makeScratch("af-gate-");
	const executions = join(root.path, "executions");
	await mkdir(executions, { recursive: true });
	const table = new FakeTable();
	const events: string[] = [];
	let probe: { launchId: string; alive: boolean } | null | "throws" = null;
	const launcher: RunnerLauncher = {
		launch: async () => "l1",
		probe: async () => {
			if (probe === "throws") throw new Error("the raf exec records cannot be read");
			return probe;
		},
		stop: async () => undefined,
	};
	const world: Gate = {
		table,
		events,
		killRemoves: true,
		unreadableAfterKill: 0,
		folderOf: (id) => new ExecutionFolder(executions, id),
		gate: undefined as never,
		git: undefined as never,
		ledger: createLedger(join(root.path, "ledger")),
		fakeGit: new FakeGit(join(root.path, "wt")),
		setProbe: (value) => {
			probe = value;
		},
		register: async (id, worktree = join(root.path, "wt", id)) =>
			world.ledger.register({ executionId: id, worktreePath: worktree, branch: `task/${id}`, repoUrl: "r", provider: "claude", role: "implement", runId: id, taskId: "t", baseline: { head: "h", branch: "b", porcelain: [], untracked: [] }, registeredAt: new Date(events.length).toISOString() }),
		dispose: () => disposeScratch(root),
	};
	const control: ProcessControl = {
		killTree: async (pid) => {
			events.push(`kill:${pid}`);
			if (world.killRemoves) table.remove(pid);
			table.unreadableReads = world.unreadableAfterKill;
		},
	};
	const recovery = { open: (id: string) => openExecutionStore(executions, id, table), launcher, table, control };
	(world as { gate: Gate["gate"] }).gate = createGitGate({ ledger: world.ledger, recovery, wait: async () => undefined });
	const ops = world.fakeGit;
	const wrapped = new Proxy(ops, { get: (target, name, receiver) => { const value = Reflect.get(target, name, receiver); return typeof value === "function" && name !== "worktreePathFor" && name !== "defaultTarget" ? (...args: unknown[]) => { events.push(`git:${String(name)}`); return (value as (...a: unknown[]) => unknown).apply(target, args); } : value; } });
	(world as { git: Gate["git"] }).git = createGatedGit(wrapped, world.gate, world.ledger);
	return world;
}

/** Writes the files a runner would have left for an execution in the given state. */
async function runState(world: Gate, id: string, state: "running" | "died" | "finished" | "not-started"): Promise<void> {
	const folder = world.folderOf(id);
	await folder.ensureDir();
	if (state === "not-started") return;
	await writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: id, pid: RUNNER.pid, createdAt: RUNNER.created, startedAt: "2030-01-01T00:00:00.000Z" }));
	await writeFileAtomic(folder.unitPath, JSON.stringify({ executionId: id, kind: "job", leader: { pid: LEADER.pid, createdAt: LEADER.created }, preparedAt: "2030-01-01T00:00:00.000Z" }));
	if (state === "running") world.table.set(RUNNER.pid, RUNNER.created);
	if (state === "finished") await writeFileAtomic(folder.exitPath, JSON.stringify({ executionId: id, reason: "exited", exitCode: 0, signal: null, endedAt: "2030-01-01T00:01:00.000Z" }));
}

describe("git after kill", () => {
	test("a run that is alive refuses every Git call and Git is not called", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "running");
		world.table.set(LEADER.pid, LEADER.created);
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "live");
		await assert.rejects(world.git.changes(entry.worktreePath, entry.baseline), GitGateRefused);
		await assert.rejects(world.git.publish(entry.worktreePath, entry.branch), GitGateRefused);
		await assert.rejects(world.git.cleanup(entry.worktreePath), GitGateRefused);
		assert.deepEqual(world.events.filter((event) => event.startsWith("git:")), [], "no Git call was made");
		assert.deepEqual(world.events.filter((event) => event.startsWith("kill:")), [], "a live run is not killed by a Git call");
	});

	test("a finished run whose unit is still there is killed first, then Git runs", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		world.table.set(LEADER.pid, LEADER.created);
		await world.git.baseline(entry.worktreePath);
		assert.deepEqual(world.events, [`kill:${LEADER.pid}`, "git:baseline"]);
	});

	test("a run whose runner died (marker, no exit) has its unit killed before Git", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "died");
		world.table.set(LEADER.pid, LEADER.created);
		await world.git.changes(entry.worktreePath, entry.baseline);
		assert.deepEqual(world.events, [`kill:${LEADER.pid}`, "git:changes"]);
	});

	test("a kill that does not take refuses the call: dead is verified, never assumed", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "died");
		world.table.set(LEADER.pid, LEADER.created);
		world.killRemoves = false;
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "unverified");
		assert.deepEqual(world.events.filter((event) => event.startsWith("git:")), []);
	});

	test("a process table that cannot be read refuses the call", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "died");
		world.table.unreadable = true;
		await assert.rejects(world.git.baseline(entry.worktreePath), GitGateRefused);
		assert.deepEqual(world.events.filter((event) => event.startsWith("git:")), []);
	});

	test("a refusal for an unreadable process table says why the table could not be read", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		world.table.set(LEADER.pid, LEADER.created);
		world.table.unreadable = true;
		world.table.unreadableError = "powershell timed out after 20000 ms and was ended (SIGTERM)";
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "unverified" && error.message.includes("powershell timed out after 20000 ms"));
		assert.ok(world.table.reads > 1 && world.table.reads < 100, `the read is repeated within a bound: ${world.table.reads} reads`);
		assert.deepEqual(world.events.filter((event) => event.startsWith("git:")), []);
	});

	test("a read that cannot be answered once, before the kill, is asked again: the kill and Git go on", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		world.table.set(LEADER.pid, LEADER.created);
		world.table.unreadableReads = 2;
		await world.git.baseline(entry.worktreePath);
		assert.deepEqual(world.events, [`kill:${LEADER.pid}`, "git:baseline"]);
	});

	test("a read right after the kill that cannot be answered (the process is still going down) is asked again, not a refusal", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		world.table.set(LEADER.pid, LEADER.created);
		world.unreadableAfterKill = 2;
		await world.git.baseline(entry.worktreePath);
		assert.deepEqual(world.events, [`kill:${LEADER.pid}`, "git:baseline"]);
	});

	test("a unit file that cannot be read refuses the call", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		await writeFileAtomic(world.folderOf("e1").unitPath, "{ not json");
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "unverified");
	});

	test("a unit leader whose pid belongs to another process now is not touched, and Git runs", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "finished");
		world.table.set(LEADER.pid, "somebody-else");
		await world.git.baseline(entry.worktreePath);
		assert.deepEqual(world.events, ["git:baseline"], "no kill");
	});

	test("a run that never started: Git runs only while no `raf exec` run for it is alive", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "not-started");
		await world.git.baseline(entry.worktreePath);
		world.setProbe({ launchId: "l1", alive: true });
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "live");
		world.setProbe("throws");
		await assert.rejects(world.git.baseline(entry.worktreePath), (error: unknown) => error instanceof GitGateRefused && error.refusal === "unclear");
		assert.equal(world.events.filter((event) => event === "git:baseline").length, 1);
	});

	test("every run of the worktree is checked, not only the newest", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const shared = join(world.folderOf("e1").root, "..", "wt", "shared");
		const first = await world.register("e1", shared);
		await world.register("e2", shared);
		await runState(world, "e1", "running");
		world.table.set(LEADER.pid, LEADER.created);
		await runState(world, "e2", "finished");
		await assert.rejects(world.git.baseline(first.worktreePath), GitGateRefused);
	});

	test("a worktree the worker did not prepare is refused", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		await assert.rejects(world.git.baseline(join(world.folderOf("x").root, "elsewhere")), (error: unknown) => error instanceof GitGateRefused && error.refusal === "unknown-worktree");
	});

	test("the start of a run and a Git call on the same worktree never interleave", async (t) => {
		const world = await gateWorld();
		t.after(() => world.dispose());
		const entry = await world.register("e1");
		await runState(world, "e1", "not-started");
		const order: string[] = [];
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const starting = world.gate.exclusive(entry.worktreePath, async () => {
			order.push("start-begins");
			await held;
			order.push("start-ends");
		});
		const inspecting = world.gate.guarded(entry.worktreePath, async () => {
			order.push("git");
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(order, ["start-begins"], "Git waits for the start to finish");
		release();
		await Promise.all([starting, inspecting]);
		assert.deepEqual(order, ["start-begins", "start-ends", "git"]);
	});
});

describe("the rule is structural", () => {
	test("no activity, and nothing but git-gate.ts and its two producers, reaches the raw Git layer", () => {
		const workerDir = new URL("../worker/", import.meta.url);
		const files: string[] = [];
		const walk = (dir: URL, prefix: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`);
				else if (entry.name.endsWith(".ts")) files.push(`${prefix}${entry.name}`);
			}
		};
		walk(workerDir, "");
		// The files that make the gated Git. Everything else may import from the Git layer nothing but its error class.
		const allowed = new Set(["git-gate.ts", "git-ops.ts", "machine.ts", "review-diff.ts"]); // review-diff.ts: the read-only diff of a review, made inside an agent start (which holds the gate, so GatedGit would wait for itself) by the hardened runGit only
		const offenders: string[] = [];
		for (const file of files.filter((name) => !name.startsWith("git/") && !allowed.has(name))) {
			for (const line of readFileSync(new URL(file, workerDir), "utf8").split("\n")) {
				if (/from "(\.\.?\/)+(worker\/)?git\/|from "(\.\.?\/)+git-ops\.ts"/u.test(line) && !/^import \{ GitLayerError \} from/u.test(line.trim())) offenders.push(`${file}: ${line.trim()}`);
			}
		}
		assert.deepEqual(offenders, [], "only the gate's own files import the Git layer; activities see GatedGit");
		for (const file of files.filter((name) => name.startsWith("activities/"))) {
			const text = readFileSync(new URL(file, workerDir), "utf8");
			assert.ok(!/GitOps|git-ops/u.test(text), `${file} must not name the raw Git operations`);
		}
	});
});
