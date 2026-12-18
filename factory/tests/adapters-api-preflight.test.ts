// Proving checks of the pre-flight of a paid call (phase 5b M3, `openai-budget` pre-flight part): a model with no price row is refused, a call whose
// worst case does not fit the run's allowance is refused with BudgetExceeded, and the answer limit sent to the provider is derived from the allowance.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { apiFiles } from "../adapters/api-model/files.ts";
import { estimateTokens, preflight } from "../adapters/api-model/preflight.ts";
import { PriceTableSchema } from "../adapters/api-model/provider.ts";
import { OpenAiSettingsSchema } from "../adapters/openai/settings.ts";
import { listing, makeApiWorld, PRICES, startInput } from "./adapters-api-helpers.ts";

const ROW = PRICES.models["model-a"];

const refusal = async (promise: Promise<unknown>): Promise<AdapterError> => {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof AdapterError, String(error));
		return error;
	}
	assert.fail("the start was not refused");
};

const sentBody = async (world: Awaited<ReturnType<typeof makeApiWorld>>, id = "exec-1"): Promise<{ max_completion_tokens: number; messages: { content: string }[] }> =>
	(JSON.parse(await fs.readFile(apiFiles(world.store(id).dir).request, "utf8")) as { body: { max_completion_tokens: number; messages: { content: string }[] } }).body;

test("preflight: the answer limit is derived from the allowance, by cost and by tokens, and never past the model's own", () => {
	const base = { bytes: 8000, bytesPerToken: 2, minOutputTokens: 1000, row: ROW };
	const inputTokens = estimateTokens(8000, 2);
	assert.equal(inputTokens, 4000);
	// No allowance: the model's own cap.
	assert.equal(preflight({ ...base, allowance: undefined }).maxOutputTokens, 4000);
	assert.equal(preflight({ ...base, allowance: { tokens: null, cost: null } }).maxOutputTokens, 4000);
	// Tokens: what is left after the input.
	assert.equal(preflight({ ...base, allowance: { tokens: 6500, cost: null } }).maxOutputTokens, 2500);
	// Cost: 4000 input tokens cost 0.008; with 0.016 allowed, 0.008 is left, which buys 1000 answer tokens at 8 per million.
	assert.equal(preflight({ ...base, allowance: { tokens: null, cost: 0.016 } }).maxOutputTokens, 1000);
	// The tighter of the two decides.
	assert.equal(preflight({ ...base, allowance: { tokens: 6500, cost: 0.016 } }).maxOutputTokens, 1000);
	// The worst case is the input and the whole permitted answer at the table's prices, and fits the allowance.
	const planned = preflight({ ...base, allowance: { tokens: null, cost: 0.016 } });
	assert.ok(Math.abs(planned.worstCaseCost - (4000 * 2 + 1000 * 8) / 1_000_000) < 1e-12);
	assert.ok(planned.worstCaseCost <= 0.016 + 1e-12);
});

test("preflight: a worst case that does not fit is BudgetExceeded, a window with no room is BadInput", () => {
	const base = { bytes: 8000, bytesPerToken: 2, minOutputTokens: 1000, row: ROW };
	const budget = (allowance: { tokens: number | null; cost: number | null }): AdapterError | null => {
		try {
			preflight({ ...base, allowance });
		} catch (error) {
			return error as AdapterError;
		}
		return null;
	};
	assert.equal(budget({ tokens: 4500, cost: null })?.code, "BudgetExceeded", "500 tokens of room is under the 1000 an answer needs");
	assert.equal(budget({ tokens: 0, cost: null })?.code, "BudgetExceeded");
	assert.equal(budget({ tokens: null, cost: 0.009 })?.code, "BudgetExceeded", "the input alone costs 0.008");
	assert.equal(budget({ tokens: null, cost: 0.001 })?.code, "BudgetExceeded", "less than the input costs");
	assert.equal(budget({ tokens: null, cost: 0 })?.code, "BudgetExceeded");
	assert.equal(budget({ tokens: 100_000, cost: 1 }), null);
	const tiny = { ...ROW, contextTokens: 4500 };
	assert.throws(() => preflight({ ...base, row: tiny, allowance: undefined }), (error: AdapterError) => error.code === "BadInput" && /no room/u.test(error.message));
});

test("openai-budget: a model with no price row is refused with nothing written, launched or sent: an unknown price is never zero", async () => {
	const world = await makeApiWorld();
	try {
		const error = await refusal(world.adapter.start(startInput(world, { model: "model-unpriced" })));
		assert.equal(error.code, "EnvironmentFailed");
		assert.match(error.message, /no row in the price table/u);
		assert.equal(world.launcher.launched.length, 0);
		assert.deepEqual(await listing(world.executionsRoot), []);
		// The environment check says the same, by name.
		const checks = await world.adapter.validateEnvironment({ model: "model-unpriced" });
		assert.equal(checks.find((check) => check.name === "openai.model")?.status, "fail");
		assert.equal((await world.adapter.validateEnvironment({ model: "model-a" })).find((check) => check.name === "openai.model")?.status, "pass");
	} finally {
		await world.dispose();
	}
});

test("openai-budget: a call over the run's allowance is BudgetExceeded with nothing written, launched or sent", async () => {
	const world = await makeApiWorld();
	try {
		for (const allowance of [{ tokens: 0, cost: 0 }, { tokens: 10, cost: null }, { tokens: null, cost: 0.000001 }]) {
			const error = await refusal(world.adapter.start(startInput(world, { allowance })));
			assert.equal(error.code, "BudgetExceeded", JSON.stringify(allowance));
			assert.equal(error.activityKind, "BudgetExceeded");
		}
		assert.equal(world.launcher.launched.length, 0);
		assert.deepEqual(await listing(world.executionsRoot), []);
	} finally {
		await world.dispose();
	}
});

test("openai-budget: the answer limit in the request is derived from the allowance; no allowance means the model's own cap", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world, { executionId: "exec-free" }));
		assert.equal((await sentBody(world, "exec-free")).max_completion_tokens, 4000);

		// A cost allowance that leaves room for 1500 answer tokens beyond the input.
		const body = await (async () => {
			await world.adapter.start(startInput(world, { executionId: "exec-probe" }));
			return sentBody(world, "exec-probe");
		})();
		const inputBytes = body.messages.reduce((sum, message) => sum + Buffer.byteLength(message.content, "utf8"), 0);
		const inputTokens = estimateTokens(inputBytes, 2);
		const cost = (inputTokens * 2 + 1500 * 8) / 1_000_000;
		await world.adapter.start(startInput(world, { executionId: "exec-capped", allowance: { tokens: null, cost } }));
		const capped = (await sentBody(world, "exec-capped")).max_completion_tokens;
		assert.ok(capped >= 1500 - 1 && capped <= 1500, `the limit is derived from the cost: ${capped}`);
		await world.adapter.start(startInput(world, { executionId: "exec-tokens", allowance: { tokens: inputTokens + 2222, cost: null } }));
		assert.equal((await sentBody(world, "exec-tokens")).max_completion_tokens, 2222);
	} finally {
		await world.dispose();
	}
});

test("openai-budget: a call that cannot fit the model's window is BadInput", async () => {
	const world = await makeApiWorld();
	try {
		const error = await refusal(world.adapter.start(startInput(world, { model: "model-small", prompt: `${"word ".repeat(1500)}\n\n## Base ref (data)\nmain\n` })));
		assert.equal(error.code, "BadInput");
		assert.match(error.message, /window/u);
	} finally {
		await world.dispose();
	}
});

test("a price table needs a source for every row, and a row of the table is data: no model name or price is in the code", () => {
	assert.equal(PriceTableSchema.safeParse({ version: "v", models: { m: { ...ROW, source: "" } } }).success, false);
	const { source: _omitted, ...noSource } = ROW;
	assert.equal(PriceTableSchema.safeParse({ version: "v", models: { m: noSource } }).success, false);
	assert.equal(PriceTableSchema.safeParse({ version: "v", models: { m: { ...ROW, extra: 1 } } }).success, false);
	// The module has no default table: settings without one do not parse.
	assert.equal(OpenAiSettingsSchema.safeParse({}).success, false);
	assert.equal(OpenAiSettingsSchema.safeParse({ prices: PRICES }).success, true);
});
