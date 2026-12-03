// UploadResults never skips a file for its size: the server's `artifacts.maxBytes` decides (413), and a refused file ends the
// activity with a non-retryable error that names the file, which blocks the run (temporal.md). No size constant lives in the worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ActivityError, CONTRACT_VERSION } from "../contracts/machine-activities.ts";
import { createMachineActivities } from "../worker/activities/index.ts";
import { WorkerApiRefused, createWorkerApi } from "../worker/client.ts";
import { briefOf, makeWorld, REPO_URL, type World } from "./worker-helpers.ts";
import type { ArtifactUpload } from "../worker/client.ts";

const V = CONTRACT_VERSION;

const prepared = async (world: World, id: string) => {
	const machine = world.machine();
	const acts = createMachineActivities(machine.deps);
	world.api.briefs.set(id, briefOf(id));
	world.script(id, [{ env: true }]);
	const workspace = (await acts.PrepareWorkspace({ contractVersion: V, executionId: id, repo: REPO_URL, baseRef: "main" })) as { worktreePath: string };
	await acts.StartAgentExecution({ contractVersion: V, executionId: id, worktreePath: workspace.worktreePath, role: "implement", agentId: "agent-1" });
	await acts.MonitorExecution({ contractVersion: V, executionId: id, logOffset: 0 });
	return { acts, machine };
};

describe("an oversize artifact", () => {
	test("the server's 413 ends UploadResults with a non-retryable error that names the file", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-over";
		const { acts, machine } = await prepared(world, id);
		await writeFile(machine.deps.open(id).folder.outputPath("stdout"), "x".repeat(1000));
		const limit = 500;
		world.api.uploadArtifact = async (runId: string, upload: ArtifactUpload) => {
			if (upload.bytes.length > limit) throw new WorkerApiRefused(413, "POST was refused with 413");
			world.api.uploads.push({ runId, upload });
			return "artifact-ok";
		};
		await assert.rejects(acts.UploadResults({ contractVersion: V, executionId: id, fileHash: id }), (error: unknown) => {
			assert.ok(error instanceof ActivityError);
			assert.equal(error.kind, "ValidationError");
			assert.equal(error.retryable, false);
			assert.match(error.message, /stdout\.log/u);
			return true;
		});
	});

	test("the limit follows the server: the same file passes under a larger limit", { timeout: 120_000 }, async (t) => {
		const world = await makeWorld(t);
		const id = "exec-limit";
		const { acts, machine } = await prepared(world, id);
		await writeFile(machine.deps.open(id).folder.outputPath("stdout"), "x".repeat(1000));
		for (const limit of [500, 5000]) {
			world.api.uploads.length = 0;
			world.api.uploadArtifact = async (runId: string, upload: ArtifactUpload) => {
				if (upload.bytes.length > limit) throw new WorkerApiRefused(413, "refused");
				world.api.uploads.push({ runId, upload });
				return "artifact-ok";
			};
			const outcome = await acts.UploadResults({ contractVersion: V, executionId: id, fileHash: id }).then(() => "uploaded", () => "blocked");
			assert.equal(outcome, limit === 500 ? "blocked" : "uploaded", `limit ${limit}`);
		}
		assert.ok(world.api.uploads.some((item) => (item.upload.metadata as { name: string }).name === "stdout.log"), "the large file is uploaded, not skipped");
	});

	test("the client reads 413 as a refusal, not an outage that is retried", async () => {
		const api = createWorkerApi({ baseUrl: "http://api.invalid", token: async () => "t", fetch: async () => new Response("{}", { status: 413 }) } as never);
		await assert.rejects(api.uploadArtifact("run-1", { artifactType: "log", bytes: Buffer.from("a"), checksum: `sha256-${"0".repeat(64)}`, clientUploadId: "6b1f1c1e-2f6a-4f0e-8d1a-0a1b2c3d4e5f", metadata: { name: "stdout.log" } }),
			(error: unknown) => error instanceof WorkerApiRefused && error.status === 413);
	});

	test("the worker source holds no size constant for uploads", () => {
		const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "activities", "results.ts"), "utf8");
		assert.doesNotMatch(source, /MAX_UPLOAD|<<\s*20|info\.size >/u);
	});
});
