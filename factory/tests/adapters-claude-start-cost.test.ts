// What a Claude start spends before the runner is launched. A chief engineer start is the first call of a Control Worker
// loop step (catalog place `loop`, no workflow task bounds it, but its S is 3 x the slowest call under load), and every program the adapter
// asks costs a process start: on the live measurement of 17 Dec the
// start was `raf exec list` (the launcher's records probe), then the environment checks one after another with `raf exec list`
// asked again, then `raf exec start`. The work that does not change an answer is not done: the checks assert on what was asked and
// on what was open together, never on elapsed time.
import assert from "node:assert/strict";
import { test } from "node:test";

import { makeWorld, startInput } from "./adapters-claude-helpers.ts";

const RAF_LIST = "rig exec list";

test("a start asks for the raf records once: the launcher's probe is the `raf exec list` check", async () => {
	const world = await makeWorld();
	try {
		await world.adapter.start(startInput(world));
		const listedByChecks = world.commands.calls.filter((call) => call === RAF_LIST).length;
		assert.equal(world.launcher.probes + listedByChecks, 1, `raf exec list ran ${world.launcher.probes} times as the probe and ${listedByChecks} times as a check`);
	} finally {
		await world.dispose();
	}
});

test("a start whose launcher cannot read the raf records is refused as before, with no launch", async () => {
	const world = await makeWorld();
	try {
		world.launcher.probeFails = true;
		await assert.rejects(world.adapter.start(startInput(world)), /raf exec records cannot be read/u);
		assert.equal(world.launcher.launched.length, 0);
	} finally {
		await world.dispose();
	}
});

test("the environment checks of a start are open together, not one after another", { timeout: 10_000 }, async () => {
	const world = await makeWorld();
	try {
		// claude --version, claude auth status and git --version are independent questions: none answers until all three are asked.
		world.commands.meetAt = 3;
		await world.adapter.start(startInput(world));
		assert.deepEqual([...world.commands.calls].sort(), ["claude --version", "claude auth status", "git --version"].sort());
	} finally {
		await world.dispose();
	}
});

test("the public environment check still asks every question, `raf exec list` included, together, and keeps its order", { timeout: 10_000 }, async () => {
	const world = await makeWorld();
	try {
		world.commands.meetAt = 4;
		const checks = await world.adapter.validateEnvironment({ model: "model-a" });
		assert.deepEqual(checks.map((check) => check.name), ["claude.executable", "claude.rig-exec", "claude.account", "claude.model", "common.git", "common.disk", "common.clock", "common.repository"]);
		assert.equal(world.commands.calls.filter((call) => call === RAF_LIST).length, 1);
	} finally {
		await world.dispose();
	}
});
