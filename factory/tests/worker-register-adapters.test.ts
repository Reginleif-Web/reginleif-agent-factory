// What the machine tells the server about itself at registration must be what SelectAgent reads (agent-adapters.md "Routing", hard filter
// "the adapter is available on an online machine"): the routing filter looks for the agent's `adapter_type` in `workers.capabilities.adapters`.
// The first live acceptance run (phase 4, part 1) found that the executor sent only `providers`, so no agent could ever be routed to a real machine.
import assert from "node:assert/strict";
import { test } from "node:test";

import { workerRunsAdapter } from "../control/routing.ts";
import { makeWorld } from "./worker-helpers.ts";

test("the registration lists the adapters that work on the machine, in the form the routing filter reads", async (t) => {
	const world = await makeWorld(t);
	let sent: { capabilities: unknown } | undefined;
	const api = Object.assign(Object.create(world.api) as object, {
		register: async (request: { capabilities: unknown }) => {
			sent = request;
			return { workerId: "w1", status: "online" as const, contractRange: { min: "3", max: "4" } };
		},
	});
	const machine = world.machine({ api: api as never });
	await machine.deps.register();
	assert.ok(sent !== undefined, "the machine registered");
	const capabilities = sent.capabilities as { adapters?: unknown };
	assert.deepEqual(capabilities.adapters, ["claude"], "one entry for each adapter that answered its capabilities");
	assert.equal(workerRunsAdapter({ adapterType: "claude" }, { status: "online", capabilities: capabilities as never }), true, "an agent whose adapter type is its provider is routable to this machine");
	assert.equal(workerRunsAdapter({ adapterType: "codex" }, { status: "online", capabilities: capabilities as never }), false, "an adapter the machine does not run is not");
});
