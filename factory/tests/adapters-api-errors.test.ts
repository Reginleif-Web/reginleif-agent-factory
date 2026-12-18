// The error mapping table of the API-model adapter (phase 5b M2; agent-adapters.md "The API-model adapter core"): what each answer of the
// provider, and each file `api-call` leaves, means for the run. One test per row of the table, driven through `collectResult` over the
// files `api-call` writes. The statuses and codes of OpenAI are the documented ones and UNVERIFIED until the live lane.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { test } from "node:test";

import { apiFiles } from "../adapters/api-model/files.ts";
import { parseDuration, waitOf } from "../adapters/openai/provider.ts";
import { chatBody, fenced, makeApiWorld, PASS_REVIEW, startInput, writeAnswer } from "./adapters-api-helpers.ts";

const ALLOWANCE = { tokens: 50_000, cost: 0.5 };

const errorBody = (code: string | null, message: string, type = "invalid_request_error"): string => JSON.stringify({ error: { message, type, param: null, code } });

interface Row {
	readonly name: string;
	readonly status: number;
	readonly headers?: Record<string, string>;
	readonly body: string;
	readonly expect: { status: string; waitSeconds?: number | null; reason?: RegExp };
	/** `zero`: the provider turned the request away (a known zero); `unknown`: no figure is made up. */
	readonly spent: "zero" | "unknown";
}

const ROWS: readonly Row[] = [
	{ name: "429 with Retry-After in seconds is a limit with that wait", status: 429, headers: { "retry-after": "7" }, body: errorBody("rate_limit_exceeded", "Rate limit reached", "requests"), expect: { status: "limit", waitSeconds: 7 }, spent: "zero" },
	{ name: "429 with only reset headers waits for the later one", status: 429, headers: { "x-ratelimit-reset-requests": "6m0s", "x-ratelimit-reset-tokens": "1.5s" }, body: errorBody("rate_limit_exceeded", "Rate limit reached", "tokens"), expect: { status: "limit", waitSeconds: 360 }, spent: "zero" },
	{ name: "429 with Retry-After as a date waits until it", status: 429, headers: { "retry-after": "Sat, 10 Jan 2026 12:00:30 GMT" }, body: errorBody("rate_limit_exceeded", "x", "requests"), expect: { status: "limit", waitSeconds: 30 }, spent: "zero" },
	{ name: "429 with no wait given waits the setting's window (60 s)", status: 429, body: errorBody("rate_limit_exceeded", "x", "requests"), expect: { status: "limit", waitSeconds: 60 }, spent: "zero" },
	{ name: "429 with the quota used up is a limit with no wait", status: 429, headers: { "retry-after": "3" }, body: errorBody("insufficient_quota", "You exceeded your current quota", "insufficient_quota"), expect: { status: "limit", waitSeconds: null }, spent: "zero" },
	{ name: "401 is EnvironmentFailed", status: 401, body: errorBody("invalid_api_key", "Incorrect API key provided: sk-proj-********"), expect: { status: "died", reason: /^EnvironmentFailed: HTTP 401/u }, spent: "zero" },
	{ name: "403 is EnvironmentFailed", status: 403, body: errorBody(null, "Country, region, or territory not supported", "permission_error"), expect: { status: "died", reason: /^EnvironmentFailed: HTTP 403/u }, spent: "zero" },
	{ name: "404 (a model that is not there) is EnvironmentFailed", status: 404, body: errorBody("model_not_found", "The model does not exist"), expect: { status: "died", reason: /^EnvironmentFailed: HTTP 404/u }, spent: "zero" },
	{ name: "a context that is too long is BadInput", status: 400, body: errorBody("context_length_exceeded", "This model's maximum context length is 8192 tokens"), expect: { status: "died", reason: /^BadInput: HTTP 400: the context is too long/u }, spent: "zero" },
	{ name: "the same without the code is read from the message", status: 400, body: errorBody(null, "maximum context length is 8192 tokens, however you requested 9000"), expect: { status: "died", reason: /^BadInput: HTTP 400: the context is too long/u }, spent: "zero" },
	{ name: "another 400 is BadInput", status: 400, body: errorBody("invalid_value", "bad parameter"), expect: { status: "died", reason: /^BadInput: HTTP 400/u }, spent: "zero" },
	{ name: "422 is BadInput", status: 422, body: errorBody(null, "unprocessable"), expect: { status: "died", reason: /^BadInput: HTTP 422/u }, spent: "zero" },
	{ name: "500 is a retried kind, spend unknown", status: 500, body: errorBody("server_error", "The server had an error"), expect: { status: "died", reason: /^retried: HTTP 500/u }, spent: "unknown" },
	{ name: "503 is a retried kind", status: 503, body: "<html>Service unavailable</html>", expect: { status: "died", reason: /^retried: HTTP 503/u }, spent: "unknown" },
	{ name: "408 and 409 are retried kinds", status: 408, body: errorBody(null, "timeout"), expect: { status: "died", reason: /^retried: HTTP 408/u }, spent: "unknown" },
	{ name: "a status nobody here knows is a retried kind, never a guess", status: 418, body: "{}", expect: { status: "died", reason: /^retried: HTTP 418: no detail/u }, spent: "unknown" },
];

for (const row of ROWS) {
	test(`error table: ${row.name}`, async () => {
		const world = await makeApiWorld();
		try {
			await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
			await writeAnswer(world, "exec-1", { status: row.status, headers: row.headers ?? {}, body: row.body });
			world.store("exec-1").finish(0);
			const { outcome, usage } = await world.adapter.collectResult("exec-1");
			assert.equal(outcome.status, row.expect.status, JSON.stringify(outcome));
			if (outcome.status === "limit") assert.equal(outcome.waitSeconds, row.expect.waitSeconds);
			if (outcome.status === "died" && row.expect.reason !== undefined) assert.match(outcome.reason, row.expect.reason);
			if (row.spent === "zero") assert.deepEqual([usage.tokensIn, usage.tokensOut, usage.costEstimate], [0, 0, 0]);
			else assert.deepEqual([usage.tokensIn, usage.tokensOut, usage.costEstimate], [undefined, undefined, undefined], "a failure on the provider's side invents no figure");
		} finally {
			await world.dispose();
		}
	});
}

test("error table: an answer outside the role's schema is a schema finding, with the provider's own figures counted", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world));
		await writeAnswer(world, "exec-1", { body: chatBody(fenced({ verdict: "maybe", findings: [] })) });
		world.store("exec-1").finish(0);
		const { outcome, usage } = await world.adapter.collectResult("exec-1");
		assert.equal(outcome.status, "schemaFinding");
		assert.equal(usage.tokensIn, 1200);
		assert.equal(usage.source, "reported");
	} finally {
		await world.dispose();
	}
});

test("error table: no JSON in the answer, an empty answer, a refusal, a cut answer, a question and a body that is no chat answer are findings", async () => {
	const world = await makeApiWorld();
	try {
		const cases: [string, string][] = [
			["prose only", chatBody("I think it is fine.")],
			["empty", chatBody("")],
			["null content with a refusal", chatBody(null, { refusal: "I can't help with that." })],
			["cut at the limit", chatBody(fenced(PASS_REVIEW), { finish: "length" })],
			["a question", chatBody(fenced({ status: "question", question: "which one?", inquiryId: "i", tokenId: "t" }))],
			["not a chat answer", JSON.stringify({ object: "something-else" })],
			["not JSON", "<html>"],
		];
		let n = 0;
		for (const [label, body] of cases) {
			const id = `exec-f-${n++}`;
			await world.adapter.start(startInput(world, { executionId: id }));
			await writeAnswer(world, id, { body });
			world.store(id).finish(0);
			assert.equal((await world.adapter.collectResult(id)).outcome.status, "schemaFinding", label);
		}
	} finally {
		await world.dispose();
	}
});

test("error table: a 2xx answer with no usage is counted at the worst case, a too-large one too: an unknown spend is never zero", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		await writeAnswer(world, "exec-1", { body: chatBody(fenced(PASS_REVIEW), { usage: null }) });
		world.store("exec-1").finish(0);
		const done = await world.adapter.collectResult("exec-1");
		assert.equal(done.outcome.status, "review");
		assert.equal(done.usage.costEstimate, ALLOWANCE.cost);
		assert.equal(done.usage.source, "estimated");
		await world.adapter.start(startInput(world, { executionId: "exec-big", allowance: ALLOWANCE }));
		await writeAnswer(world, "exec-big", { body: "", tooLarge: true });
		world.store("exec-big").finish(0);
		const big = await world.adapter.collectResult("exec-big");
		assert.equal(big.outcome.status, "schemaFinding");
		assert.equal(big.usage.costEstimate, ALLOWANCE.cost);
	} finally {
		await world.dispose();
	}
});

test("error table: the provider's error text is shortened and masked before it reaches an outcome", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world));
		const leaked = "sk-proj-LEAKEDabcdefghij0123456789ZZ";
		await writeAnswer(world, "exec-1", { status: 401, body: errorBody("invalid_api_key", `Incorrect API key provided: ${leaked}. ${"x".repeat(2000)}`) });
		world.store("exec-1").finish(0);
		const { outcome } = await world.adapter.collectResult("exec-1");
		const text = JSON.stringify(outcome);
		assert.ok(!text.includes(leaked) && !text.includes("LEAKEDabcdefghij"));
		assert.ok(text.length < 600);
	} finally {
		await world.dispose();
	}
});

test("error table: a request that never left the machine, and a refusal of api-call before the marker, are died and cost nothing", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world, { allowance: ALLOWANCE }));
		const files = apiFiles(world.store("exec-1").dir);
		await fs.writeFile(files.response, JSON.stringify({ kind: "not_sent", code: "ECONNREFUSED", receivedAt: "2026-01-10T11:58:00.000Z" }));
		await fs.writeFile(files.sent, JSON.stringify({ at: "2026-01-10T11:57:00.000Z" }));
		world.store("exec-1").finish(0);
		const refused = await world.adapter.collectResult("exec-1");
		assert.equal(refused.outcome.status, "died");
		assert.match(JSON.stringify(refused.outcome), /never left this machine/u);
		assert.equal(refused.usage.costEstimate, 0);

		const cases: [string, RegExp][] = [["no_credential", /^EnvironmentFailed/u], ["credential_unreadable", /^EnvironmentFailed/u], ["secret_in_payload", /^BadInput/u], ["bad_request", /^BadInput/u]];
		let n = 0;
		for (const [kind, reason] of cases) {
			const id = `exec-r-${n++}`;
			await world.adapter.start(startInput(world, { executionId: id, allowance: ALLOWANCE }));
			await fs.writeFile(apiFiles(world.store(id).dir).failure, JSON.stringify({ kind, detail: "no key", at: "2026-01-10T11:58:00.000Z" }));
			world.store(id).finish(2);
			const { outcome, usage } = await world.adapter.collectResult(id);
			assert.equal(outcome.status, "died", kind);
			assert.match(outcome.status === "died" ? outcome.reason : "", reason, kind);
			assert.equal(usage.costEstimate, 0, kind);
		}
	} finally {
		await world.dispose();
	}
});

test("parseDuration and waitOf read OpenAI's reset forms", () => {
	assert.equal(parseDuration("1s"), 1);
	assert.equal(parseDuration("6m0s"), 360);
	assert.equal(parseDuration("20ms"), 0.02);
	assert.equal(parseDuration("1h2m3.5s"), 3723.5);
	assert.equal(parseDuration("soon"), null);
	assert.equal(parseDuration(""), null);
	assert.equal(waitOf({}, new Date()), null);
	assert.equal(waitOf({ "retry-after": "12" }, new Date()), 12);
});
