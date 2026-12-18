// The lookup table of recovery (architecture.md, "Execution on the machine"): collect / attach / died / start / unclear, and the
// read-only inspection of an unclear state (D16, F10), over a real execution folder and a table the test controls.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import type { RunnerLauncher } from "../adapters/runner-boundary.ts";
import { writeFileAtomic } from "../deploy/owned-write.ts";
import { ExecutionFolder } from "../runner/execution-folder.ts";
import { decide } from "../worker/recovery.ts";
import { openExecutionStore } from "../worker/runner-wiring.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";
import { FakeTable } from "./runner-harness.ts";

type Probe = { launchId: string; alive: boolean } | null | "throws";

async function world(probe: Probe = null) {
	const root = await makeScratch("af-recovery-");
	const table = new FakeTable();
	let current = probe;
	const launcher: RunnerLauncher = {
		launch: async () => "l1",
		probe: async () => {
			if (current === "throws") throw new Error("records unreadable");
			return current;
		},
		stop: async () => undefined,
	};
	const open = (id: string) => openExecutionStore(root.path, id, table);
	const ports = { open, launcher, table, control: { killTree: async () => undefined } };
	const folder = new ExecutionFolder(root.path, "e1");
	await folder.ensureDir();
	return {
		ports,
		table,
		folder,
		setProbe: (value: Probe) => {
			current = value;
		},
		marker: () => writeFileAtomic(folder.markerPath, JSON.stringify({ executionId: "e1", pid: 100, createdAt: "created-100", startedAt: "2030-01-01T00:00:00.000Z" })),
		exit: () => writeFileAtomic(folder.exitPath, JSON.stringify({ executionId: "e1", reason: "exited", exitCode: 0, signal: null, endedAt: "2030-01-01T00:01:00.000Z" })),
		dispose: () => disposeScratch(root),
		mkdirAt: (path: string) => mkdir(path),
	};
}

describe("the lookup table", () => {
	test("an exit file: collect", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		await w.exit();
		assert.equal((await decide(w.ports, "e1")).action, "collect");
	});

	test("a marker and a live runner (pid and creation time): attach", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		w.table.set(100, "created-100");
		assert.equal((await decide(w.ports, "e1")).action, "attach");
	});

	test("a marker and no runner, or its pid taken by another process: died", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		assert.equal((await decide(w.ports, "e1")).action, "died");
		w.table.set(100, "another-process");
		assert.equal((await decide(w.ports, "e1")).action, "died");
	});

	test("no marker and no raf exec run, or an ended or pruned one: start", async (t) => {
		const w = await world(null);
		t.after(() => w.dispose());
		assert.equal((await decide(w.ports, "e1")).action, "start");
		w.setProbe({ launchId: "l1", alive: false });
		assert.equal((await decide(w.ports, "e1")).action, "start");
	});

	test("no marker but a live raf exec run (the runner is still starting): attach", async (t) => {
		const w = await world({ launchId: "l1", alive: true });
		t.after(() => w.dispose());
		assert.equal((await decide(w.ports, "e1")).action, "attach");
	});

	test("an unreadable marker (F10): unclear, with what the inspection saw", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.mkdirAt(w.folder.markerPath); // a folder where the file should be
		const verdict = await decide(w.ports, "e1");
		assert.equal(verdict.action, "unclear");
		assert.ok(verdict.evidence.some((line) => line.startsWith("marker: unreadable")), verdict.evidence.join("; "));
	});

	test("an unreadable exit file is never read as 'no end': unclear even when the runner is gone", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		await w.mkdirAt(w.folder.exitPath);
		assert.equal((await decide(w.ports, "e1")).action, "unclear");
	});

	test("a process table that cannot be read: unclear", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		w.table.unreadable = true;
		w.table.unreadableError = "powershell timed out after 20000 ms";
		const verdict = await decide(w.ports, "e1");
		assert.equal(verdict.action, "unclear");
		assert.ok(verdict.evidence.some((line) => line.includes("powershell timed out after 20000 ms")), `the evidence keeps the underlying error: ${verdict.evidence.join("; ")}`);
	});

	test("an unclear folder whose runner table read fails: the evidence names the error of that read", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.marker();
		await w.mkdirAt(w.folder.exitPath);
		w.table.unreadable = true;
		w.table.unreadableError = "powershell exit 3221225794";
		const verdict = await decide(w.ports, "e1");
		assert.equal(verdict.action, "unclear");
		assert.ok(verdict.evidence.includes("runner process: unreadable: powershell exit 3221225794"), verdict.evidence.join("; "));
	});

	test("the records of raf exec cannot be read and there is no marker: unclear, not start", async (t) => {
		const w = await world("throws");
		t.after(() => w.dispose());
		const verdict = await decide(w.ports, "e1");
		assert.equal(verdict.action, "unclear");
		assert.ok(verdict.evidence.some((line) => line.includes("raf exec records")));
	});

	test("the inspection settles an unclear folder when the rest agrees: a live raf exec run means attach", async (t) => {
		const w = await world({ launchId: "l1", alive: true });
		t.after(() => w.dispose());
		await w.mkdirAt(w.folder.markerPath);
		assert.equal((await decide(w.ports, "e1")).action, "attach");
	});

	test("the inspection never writes: the folder is as it was", async (t) => {
		const w = await world();
		t.after(() => w.dispose());
		await w.mkdirAt(w.folder.markerPath);
		const { readdirSync } = await import("node:fs");
		const before = readdirSync(w.folder.dir).sort();
		await decide(w.ports, "e1");
		assert.deepEqual(readdirSync(w.folder.dir).sort(), before);
		assert.ok(join(w.folder.dir, "started.json"));
	});
});
