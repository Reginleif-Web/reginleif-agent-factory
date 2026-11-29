// Replay of histories recorded on OLD workflow code (testing.md "Replay histories"): tests/replay/recorded/*.json were recorded before
// the patch named in the file's header comment existed, so the current workflow code must replay them without nondeterminism. A
// change to the waiting schedule or to the commands of a data conflict that is not behind its PatchGate diverges here.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Worker } from "@temporalio/worker";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { controlBundle } from "../temporal/task-stub.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "recorded");

/**
 * recorded/infra-conflict-fixed-pace.json: the lifecycle of a task whose commit is refused with StaleProjection, recorded on 4ca725a
 * (before the patch `infra-backoff`): 14 rounds of a fixed 8 s pace and no notice. Replaying it on the current code proves the old
 * schedule and the absence of the data-conflict notice are kept for a history that has no `infra-backoff` marker.
 */
const savedFiles = (): string[] => readdirSync(DIR).filter((name) => name.endsWith(".json")).sort();

describe("histories recorded on old workflow code replay on the current workflow code", () => {
	test("at least the fixed-pace data-conflict history is saved", () => {
		assert.ok(savedFiles().includes("infra-conflict-fixed-pace.json"));
	});

	test("every recorded history replays without nondeterminism", async () => {
		const files = savedFiles();
		const histories = files.map((file) => ({ workflowId: file, history: historyFromJSON(JSON.parse(readFileSync(join(DIR, file), "utf8"))) }));
		const failures: string[] = [];
		let replayed = 0;
		for await (const result of Worker.runReplayHistories({ workflowBundle: await controlBundle() }, histories)) {
			replayed++;
			if (result.error !== undefined) failures.push(`${result.workflowId}: ${result.error.message}`);
		}
		assert.deepEqual(failures, [], `replay diverged from a history recorded on old code (a change to a live path needs a PatchGate):\n${failures.join("\n")}`);
		assert.equal(replayed, files.length);
	});
});
