// Proving checks of `api-lost-request` (phase 5b M2): a run that dies BEFORE the `sent` marker is `died` and safe to retry; one that dies AFTER it
// and has no answer is `unclear`, is never sent again by itself, and costs the worst case (the allowance). The decision is made on the
// marker, written just before the HTTP request; the last test proves the order with the real `api-call` program and a real (local) server.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { spawnHidden as spawn } from "../process-hygiene/hidden-process.ts";
import { apiFiles } from "../adapters/api-model/files.ts";
import { chatBody, fenced, makeApiWorld, PASS_REVIEW, startInput, writeSent, type ApiWorld } from "./adapters-api-helpers.ts";
import { startFakeApi } from "./adapters-api-server.ts";
import { exited, within } from "./runner-wait.ts";

const API_CALL_MAIN = fileURLToPath(new URL("../adapters/api-model/api-call-main.ts", import.meta.url));

const ALLOWANCE = { tokens: 50_000, cost: 0.5 };

/** Starts a run and lets its runner die (a marker, no exit file) or end. */
async function started(world: ApiWorld, patch: Parameters<typeof startInput>[1] = {}): Promise<void> {
	await world.adapter.start(startInput(world, { allowance: ALLOWANCE, ...patch }));
	world.store("exec-1").startRunner();
}

test("api-lost-request: a runner that died before it sent anything is `died`, costs nothing, and a repeated start launches nothing", async () => {
	const world = await makeApiWorld();
	try {
		await started(world);
		world.store("exec-1").gone = true;
		assert.equal(await world.adapter.attach("exec-1"), "died");
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "died");
		assert.match(JSON.stringify(collected.outcome), /never sent/u);
		// A proof that nothing left the machine is a known zero, not an unknown one.
		assert.equal(collected.usage.tokensIn, 0);
		assert.equal(collected.usage.costEstimate, 0);
		// The worker's own table decides a new attempt (a new execution id); the same id never starts a second runner.
		const again = await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		assert.equal(again.launchId, "rig-run-1");
		assert.equal(world.launcher.launched.length, 1);
	} finally {
		await world.dispose();
	}
});

test("api-lost-request: a runner that died after the marker and left no answer is `unclear`, is not resent, and costs the whole allowance", async () => {
	const world = await makeApiWorld();
	try {
		await started(world);
		await writeSent(world, "exec-1");
		world.store("exec-1").gone = true;
		assert.equal(await world.adapter.attach("exec-1"), "unclear");
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "unclear");
		// The reservation the run held is what it is counted as having spent: the unknown is never zero.
		assert.equal(collected.usage.costEstimate, ALLOWANCE.cost);
		assert.equal((collected.usage.tokensIn ?? 0) + (collected.usage.tokensOut ?? 0), ALLOWANCE.tokens);
		assert.equal(collected.usage.source, "estimated");
		const again = await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		assert.equal(again.launchId, "rig-run-1");
		assert.equal(world.launcher.launched.length, 1, "a run with a sent marker is never launched again");
	} finally {
		await world.dispose();
	}
});

test("api-lost-request: without an allowance the worst case is the call's own: the input and the whole permitted answer at the table's price", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world));
		world.store("exec-1").startRunner();
		await writeSent(world, "exec-1");
		world.store("exec-1").gone = true;
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "unclear");
		const record = JSON.parse(await fs.readFile(apiFiles(world.store("exec-1").dir).run, "utf8")) as { worstCaseCost: number; inputTokens: number; maxOutputTokens: number };
		assert.equal(collected.usage.costEstimate, record.worstCaseCost);
		assert.equal(collected.usage.tokensOut, record.maxOutputTokens);
		assert.equal(collected.usage.tokensIn, record.inputTokens);
		assert.ok((collected.usage.costEstimate ?? 0) > 0);
	} finally {
		await world.dispose();
	}
});

test("api-lost-request: a runner that ended by timeout or stop is `unclear` with a marker and `died` without one", async () => {
	const world = await makeApiWorld();
	try {
		for (const [id, marker] of [["exec-timeout-sent", true], ["exec-stopped-unsent", false]] as const) {
			await world.adapter.start(startInput(world, { executionId: id, allowance: ALLOWANCE }));
			const store = world.store(id);
			store.startRunner();
			if (marker) await writeSent(world, id);
			store.finish(null, id === "exec-timeout-sent" ? "timeout" : "stopped");
			assert.equal(await world.adapter.attach(id), "collect");
			assert.equal((await world.adapter.collectResult(id)).outcome.status, marker ? "unclear" : "died", id);
		}
	} finally {
		await world.dispose();
	}
});

test("api-lost-request: while the request is out the run reports no spend, so the monitor does not stop it at once", async () => {
	const world = await makeApiWorld();
	try {
		await started(world);
		await writeSent(world, "exec-1");
		const status = await world.adapter.getStatus("exec-1");
		assert.equal(status.state, "running");
		assert.equal(status.usage.costEstimate, undefined);
		assert.equal(status.usage.tokensIn, undefined);
	} finally {
		await world.dispose();
	}
});

test("api-lost-request: the real api-call writes the marker before the request leaves, never sends a second time, and a kill after the marker is `unclear`", async (t) => {
	const server = await startFakeApi(() => "hang");
	t.after(() => server.close());
	const world = await makeApiWorld({ core: { apiCallScriptPath: API_CALL_MAIN }, openai: { baseUrl: server.url }, provider: (p) => ({ ...p, credential: null }) });
	try {
		await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		const files = apiFiles(store.dir);
		const run = (): ReturnType<typeof spawn> => spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: {}, stdio: "ignore", windowsHide: true });

		const first = run();
		const arrived = await within(server.firstRequest, 30_000, "the request at the fake server");
		// The server has the request, so the marker was written before it: the order that carries the rule.
		assert.equal(JSON.parse(await fs.readFile(files.sent, "utf8")).at.length > 0, true);
		assert.equal(await fs.stat(files.response).then(() => true, () => false), false, "no answer yet");
		assert.equal(arrived.headers.authorization, undefined, "an endpoint with no key gets no Authorization header");
		const closed = exited(first);
		first.kill();
		await within(closed, 30_000, "the killed api-call");

		store.startRunner();
		store.gone = true;
		assert.equal(await world.adapter.attach("exec-1"), "unclear");
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "unclear");
		assert.equal(collected.usage.costEstimate, ALLOWANCE.cost);

		// A second api-call for the same execution finds the marker and sends nothing.
		const second = run();
		assert.equal(await within(exited(second), 30_000, "the second api-call"), 3);
		assert.equal(server.requests.length, 1, "the request was sent once, never again");
	} finally {
		await world.dispose();
	}
});

test("the real api-call, answered: the answer file is complete, the run is collected with the provider's own figures, and nothing is sent twice", async (t) => {
	const answer = chatBody(fenced(PASS_REVIEW), { usage: { prompt_tokens: 1200, completion_tokens: 300 } });
	const server = await startFakeApi(() => ({ status: 200, body: answer }));
	t.after(() => server.close());
	const world = await makeApiWorld({ core: { apiCallScriptPath: API_CALL_MAIN }, openai: { baseUrl: server.url }, provider: (p) => ({ ...p, credential: null }) });
	try {
		await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		const store = world.store("exec-1");
		const spec = store.spec;
		assert.ok(spec);
		const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: {}, stdio: "ignore", windowsHide: true });
		assert.equal(await within(exited(child), 30_000, "api-call"), 0);
		store.startRunner();
		store.finish(0);
		const collected = await world.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "review");
		assert.equal(collected.usage.source, "reported");
		assert.equal(collected.usage.tokensIn, 1200);
		assert.equal(collected.usage.tokensOut, 300);
		// 1200 x 2 + 300 x 8 per million, at the table's prices.
		assert.equal(collected.usage.costEstimate, (1200 * 2 + 300 * 8) / 1_000_000);
		assert.equal(collected.usage.priceTableVersion, "test-prices-1");
		const sent = JSON.parse(server.requests[0]?.body ?? "{}") as { model: string; max_completion_tokens: number; messages: { role: string; content: string }[] };
		assert.equal(sent.model, "model-a");
		assert.ok(sent.max_completion_tokens <= 4000 && sent.max_completion_tokens >= 1000);
		assert.ok(sent.messages[1]?.content.includes("<<<DIFF"), "the diff is in the request");
	} finally {
		await world.dispose();
	}
});
