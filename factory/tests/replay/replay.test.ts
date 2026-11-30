// Replay check (temporal.md "Versioning", testing.md "Replay histories"): every saved history of tests/replay/*.json runs against the
// workflow code as it is now. A workflow change that is not behind a PatchGate makes the replay diverge from a history recorded before
// it, and the test fails naming the file. No database and no server: replay only reads the history and runs the workflow code.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Worker } from "@temporalio/worker";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { controlBundle } from "../temporal/task-stub.ts";

const DIR = dirname(fileURLToPath(import.meta.url));

/** One saved history per state path of the task lifecycle (the names tests/replay/generate.ts writes). */
export const REPLAY_FILES = [
	"happy-path", "no-agent", "block-resume", "repair-loop", "review-findings", "question",
	"usage-limit-wait", "died-blocked", "planner-children", "stop", "pause", "cancel",
] as const;

const savedFiles = (): string[] => readdirSync(DIR).filter((name) => name.endsWith(".json")).sort();

describe("saved workflow histories replay on the current workflow code", () => {
	test("the saved histories are exactly the 12 state paths", () => {
		assert.deepEqual(savedFiles(), REPLAY_FILES.map((name) => `${name}.json`).sort());
	});

	test("every history replays without nondeterminism", async () => {
		const files = savedFiles();
		const histories = files.map((file) => ({ workflowId: file, history: historyFromJSON(JSON.parse(readFileSync(join(DIR, file), "utf8"))) }));
		const failures: string[] = [];
		let replayed = 0;
		for await (const result of Worker.runReplayHistories({ workflowBundle: await controlBundle() }, histories)) {
			replayed++;
			if (result.error !== undefined) failures.push(`${result.workflowId}: ${result.error.message}`);
		}
		assert.deepEqual(failures, [], `replay diverged from the saved history (a change to a live path needs a PatchGate, see testing.md):\n${failures.join("\n")}`);
		assert.equal(replayed, files.length);
	});
});
