// PatchGate against a recorded history (temporal.md "Versioning"): a change behind patchGate.isNew replays clean on a history recorded
// before the change, a fresh run takes the new path and records the marker, and the same change without the gate fails the replay.
// The workflows are test-only (no production workflow uses a patch yet); the history comes from a real run on the time-skipping bench.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Worker, bundleWorkflowCode, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { startTimeSkipping, workflowsPathOf } from "../temporal/bench.ts";

type History = Awaited<ReturnType<WorkflowHandle["fetchHistory"]>>;
const QUEUE = "patch-gate-bench";
let runs = 0;
const pathOf = (name: string): string => workflowsPathOf(new URL(`./${name}.workflow.ts`, import.meta.url).href);
const activities = { Step: async (name: string): Promise<string> => name };

let env: TestWorkflowEnvironment;

before(async () => {
	env = await startTimeSkipping();
});
after(async () => {
	await env.teardown();
});

/** Runs the workflow of `file` to its end on the bench and returns its result and history. */
const run = async (file: string): Promise<{ result: string[]; history: History }> => {
	const worker = await Worker.create({
		connection: env.nativeConnection, taskQueue: QUEUE, workflowsPath: pathOf(file), activities, enableNonLocalActivities: false,
	});
	return worker.runUntil(async () => {
		const handle = await env.client.workflow.start("Gated", { taskQueue: QUEUE, workflowId: `gated-${file}-${++runs}` });
		return { result: (await handle.result()) as string[], history: await handle.fetchHistory() };
	});
};

const replayError = async (history: History, bundle: WorkflowBundleWithSourceMap): Promise<Error | undefined> => {
	for await (const result of Worker.runReplayHistories({ workflowBundle: bundle }, [{ workflowId: "gated", history }])) return result.error;
	throw new Error("the replay yielded no result");
};

const hasPatchMarker = (history: History): boolean => (history.events ?? []).some((event) => event.markerRecordedEventAttributes?.markerName === "core_patch");

describe("PatchGate and replay", () => {
	test("a change behind the gate replays clean on the history recorded before it; the fresh run takes the new path", async () => {
		const old = await run("patch-gate-old");
		assert.deepEqual(old.result, ["first", "last"]);
		assert.equal(hasPatchMarker(old.history), false);

		assert.equal(await replayError(old.history, await bundleWorkflowCode({ workflowsPath: pathOf("patch-gate-patched") })), undefined);

		const fresh = await run("patch-gate-patched");
		assert.deepEqual(fresh.result, ["first", "middle", "last"]);
		assert.equal(hasPatchMarker(fresh.history), true);
		assert.equal(await replayError(fresh.history, await bundleWorkflowCode({ workflowsPath: pathOf("patch-gate-patched") })), undefined);
	});

	test("the same change without the gate fails the replay of the old history", async () => {
		const old = await run("patch-gate-old");
		const error = await replayError(old.history, await bundleWorkflowCode({ workflowsPath: pathOf("patch-gate-ungated") }));
		assert.ok(error !== undefined, "an ungated change must not replay clean");
	});
});
