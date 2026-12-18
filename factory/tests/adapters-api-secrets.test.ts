// Proving checks of the secret rules of the API-model adapter (phase 5b M2, M7; security.md "The model API key"):
//   - a secret in the outgoing payload refuses the send, it is never masked (the diff of a review included);
//   - the key lives only in the credential store: `api-call` reads it by name for the one call, and it reaches no file, no outcome, no log line,
//     no check, no launch spec and no environment (the `secret-canary` of the adapter's half, extended to the outputs of `api-call` and the execution folder).
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { test } from "node:test";

import { AdapterError } from "../adapters/api.ts";
import { runApiCall } from "../adapters/api-model/call.ts";
import { apiFiles } from "../adapters/api-model/files.ts";
import { maskKnownValues } from "../lib/secret-scan.ts";
import { CREDENTIAL_OPENAI_KEY, knownSecretValues, memoryCredentials, type CredentialStore } from "../worker/credentials.ts";
import { openAiSettingsFor } from "../worker/openai-wiring.ts";
import { layoutOf, parseWorkerSettings } from "../worker/settings.ts";
import { chatBody, everyText, fenced, KEY, KEY_MIDDLE, listing, makeApiWorld, PASS_REVIEW, PRICES, REVIEW_PROMPT, startInput, type ApiWorld } from "./adapters-api-helpers.ts";
import { startFakeApi } from "./adapters-api-server.ts";

const refusal = async (promise: Promise<unknown>): Promise<AdapterError> => {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof AdapterError, String(error));
		return error;
	}
	assert.fail("the start was not refused");
};

// Values of the shapes security.md T12 lists; made up for the tests, none of them a real credential.
const LEAK = "sk-proj-ZZleak0123456789ABCDEFghij";
const RANDOM_TOKEN = "Xk3Lp9QrTz7WmN2VbC8DfG5HjA4sEu6YoI1Rq0Pw";

test("secret in the payload: the task text, the diff, and a random token in it each refuse the send; nothing is written, launched or masked", async () => {
	const world = await makeApiWorld();
	try {
		const bad: [string, () => void, string][] = [
			["a key in the task text", () => undefined, `The key is ${LEAK}\n\n${REVIEW_PROMPT}`],
			["a key in the diff", () => { world.diff.next = { kind: "ok", diff: `diff --git a/c.ts b/c.ts\n+const apiKey = "${LEAK}";\n` }; }, REVIEW_PROMPT],
			["a random token in the diff", () => { world.diff.next = { kind: "ok", diff: `+const token = "${RANDOM_TOKEN}";\n` }; }, REVIEW_PROMPT],
			["a private key block in the diff", () => { world.diff.next = { kind: "ok", diff: "+-----BEGIN RSA PRIVATE KEY-----\n+MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n" }; }, REVIEW_PROMPT],
		];
		for (const [label, arrange, prompt] of bad) {
			arrange();
			const error = await refusal(world.adapter.start(startInput(world, { prompt })));
			assert.equal(error.code, "BadInput", label);
			assert.match(error.message, /matches the secret pattern/u, label);
			assert.ok(!error.message.includes(LEAK) && !error.message.includes(RANDOM_TOKEN) && !error.message.includes("MIIBOg"), `${label}: the refusal names the pattern, not the text`);
			world.diff.next = { kind: "ok", diff: "+ok\n" };
		}
		assert.equal(world.launcher.launched.length, 0);
		assert.deepEqual(await listing(world.executionsRoot), [], "no request file was written: a refused payload is not kept anywhere");
		// The same call without the secret is sent: the refusals above are not a vacuous failure of the test world.
		await world.adapter.start(startInput(world));
		assert.equal(world.launcher.launched.length, 1);
	} finally {
		await world.dispose();
	}
});

test("the diff of a review: a ref that is not a ref, no base ref at all, and a diff over the size cap are BadInput; the diff is asked for with the cap", async () => {
	const world = await makeApiWorld({ core: { maxDiffBytes: 5000 } });
	try {
		const cases: [string, string][] = [["a base ref with an option", "## Base ref (data)\n--output=/etc/x"], ["a base ref with a space", "## Base ref (data)\nmain evil"], ["no base ref", "just the task"]];
		for (const [label, tail] of cases) {
			const error = await refusal(world.adapter.start(startInput(world, { prompt: `Review.\n\n${tail}\n` })));
			assert.equal(error.code, "BadInput", label);
		}
		assert.equal(world.diff.calls.length, 0, "no Git ran for a ref that is not one");
		world.diff.next = { kind: "too_large", bytes: 9000 };
		const big = await refusal(world.adapter.start(startInput(world)));
		assert.equal(big.code, "BadInput");
		assert.match(big.message, /9000 bytes, over the 5000/u);
		assert.equal(world.diff.calls[0]?.maxBytes, 5000);
		assert.equal(world.diff.calls[0]?.baseRef, "main");
		assert.equal(world.diff.calls[0]?.repositoryUrl, "https://example.invalid/owner/repo.git");
		assert.equal(world.launcher.launched.length, 0);
	} finally {
		await world.dispose();
	}
});

test("a plan or a generate run makes no diff and needs no base ref", async () => {
	const world = await makeApiWorld();
	try {
		await world.adapter.start(startInput(world, { role: "plan", prompt: "Plan it." }));
		assert.equal(world.diff.calls.length, 0);
	} finally {
		await world.dispose();
	}
});

// ----------------------------------------------------------------------------------------------------------- api-call

const callPorts = (credentials: CredentialStore, log: string[] = []) => ({ fetch, credentials, now: () => new Date("2026-01-10T11:57:00.000Z"), log: (line: string) => log.push(line), timeoutMs: 30_000 });

async function withKeyedWorld(handler: Parameters<typeof startFakeApi>[0]): Promise<{ world: ApiWorld; server: Awaited<ReturnType<typeof startFakeApi>> }> {
	const server = await startFakeApi(handler);
	const world = await makeApiWorld({ openai: { baseUrl: server.url } });
	return { world, server };
}

test("api-call: the key is read by name from the credential store, sent as the bearer of the one request, and is in no file, line or outcome", async () => {
	const { world, server } = await withKeyedWorld(() => ({ status: 200, body: chatBody(fenced(PASS_REVIEW)) }));
	try {
		const checks = await world.adapter.validateEnvironment({ model: "model-a" });
		assert.equal(checks.find((check) => check.name === "openai.key")?.detail, "present");
		const started = await world.adapter.start(startInput(world, { allowance: { tokens: 50_000, cost: 0.5 } }));
		const store = world.store("exec-1");
		const lines: string[] = [];
		assert.equal(await runApiCall(apiFiles(store.dir), callPorts(world.credentials, lines)), "answered");
		assert.equal(server.requests[0]?.headers.authorization, `Bearer ${KEY}`, "the provider is sent the key");

		store.startRunner();
		store.finish(0);
		const collected = await world.adapter.collectResult("exec-1");
		const status = await world.adapter.getStatus("exec-1");
		const streamed = await world.adapter.streamOutput("exec-1", 0);
		const request = JSON.parse(await fs.readFile(apiFiles(store.dir).request, "utf8")) as { auth: { credential: string } };
		const folderText = await everyText(world.root);
		await world.adapter.cleanup("exec-1");
		const sinks = [
			folderText,
			JSON.stringify(store.spec),
			JSON.stringify(started),
			JSON.stringify(collected),
			JSON.stringify(status),
			JSON.stringify(streamed),
			JSON.stringify(checks),
			JSON.stringify(await world.adapter.getCapabilities()),
			lines.join("\n"),
			world.commands.calls.join("\n"),
			JSON.stringify(world.launcher.launched),
		].join("\n");
		assert.ok(!sinks.includes(KEY), "the whole key is in a sink");
		assert.ok(!sinks.includes(KEY_MIDDLE), "a part of the key is in a sink");
		// What the request file and the spec do carry: the credential's NAME, never its value; and no environment at all.
		assert.equal(request.auth.credential, "openai-key");
		// The scan covered the files of the execution folder: the request, the run record, the marker and the answer.
		for (const fact of ['"credential":"openai-key"', '"worstCaseCost"', '"at":"2026-01-10T11:57:00.000Z"', "chatcmpl-test"]) assert.ok(folderText.includes(fact), `the scan did not cover ${fact}`);
		assert.deepEqual(store.spec?.env, {});
		assert.deepEqual(store.spec?.envAllow, []);
	} finally {
		await server.close();
		await world.dispose();
	}
});

test("api-call: the request file holds the credential's name and the task, and no Authorization header; one that has one is not a request", async () => {
	const { world, server } = await withKeyedWorld(() => ({ status: 200, body: "{}" }));
	try {
		await world.adapter.start(startInput(world));
		const files = apiFiles(world.store("exec-1").dir);
		const request = JSON.parse(await fs.readFile(files.request, "utf8")) as { auth: { credential: string }; headers: Record<string, string> };
		assert.deepEqual(request.auth, { credential: "openai-key" });
		assert.ok(!Object.keys(request.headers).some((name) => /authorization/iu.test(name)));
		// A request file that carries a credential header is refused by api-call before anything else happens.
		await fs.writeFile(files.request, JSON.stringify({ ...request, url: `${server.url}/v1/chat/completions`, method: "POST", body: {}, maxResponseBytes: 1000, headers: { Authorization: `Bearer ${KEY}` } }));
		assert.equal(await runApiCall(files, callPorts(world.credentials)), "refused");
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
		await world.dispose();
	}
});

test("api-call: no key, an unreadable store, and a payload that was changed into one with a secret each refuse BEFORE the marker, and nothing is sent", async () => {
	const { world, server } = await withKeyedWorld(() => ({ status: 200, body: "{}" }));
	try {
		const ids = ["exec-nokey", "exec-store", "exec-tamper", "exec-self"];
		for (const id of ids) await world.adapter.start(startInput(world, { executionId: id }));
		const failureOf = async (id: string): Promise<{ kind: string; detail: string }> => JSON.parse(await fs.readFile(apiFiles(world.store(id).dir).failure, "utf8")) as { kind: string; detail: string };
		const sentOf = (id: string): Promise<boolean> => fs.stat(apiFiles(world.store(id).dir).sent).then(() => true, () => false);

		assert.equal(await runApiCall(apiFiles(world.store("exec-nokey").dir), callPorts(memoryCredentials({}))), "refused");
		assert.equal((await failureOf("exec-nokey")).kind, "no_credential");

		const broken: CredentialStore = { read: async () => { throw new Error(`the credential store cannot be read (exit 5): ${KEY}`); } };
		assert.equal(await runApiCall(apiFiles(world.store("exec-store").dir), callPorts(broken)), "refused");
		assert.equal((await failureOf("exec-store")).kind, "credential_unreadable");

		// The request file was a clean one at the adapter's check; a secret is in it by the time api-call reads it.
		const files = apiFiles(world.store("exec-tamper").dir);
		const request = JSON.parse(await fs.readFile(files.request, "utf8")) as { body: { messages: { content: string }[] } };
		request.body.messages[1]!.content += `\n${LEAK}`;
		await fs.writeFile(files.request, JSON.stringify(request));
		assert.equal(await runApiCall(files, callPorts(world.credentials)), "refused");
		assert.equal((await failureOf("exec-tamper")).kind, "secret_in_payload");

		// A payload that holds the key itself, in a form no pattern knows, is refused by the value.
		const own = apiFiles(world.store("exec-self").dir);
		const ownRequest = JSON.parse(await fs.readFile(own.request, "utf8")) as { body: { messages: { content: string }[] } };
		const odd = "not-a-known-shape-0123456789";
		ownRequest.body.messages[1]!.content += `\n${odd}`;
		await fs.writeFile(own.request, JSON.stringify(ownRequest));
		assert.equal(await runApiCall(own, callPorts(memoryCredentials({ "openai-key": odd }))), "refused");
		assert.equal((await failureOf("exec-self")).kind, "secret_in_payload");

		for (const id of ids) {
			assert.equal(await sentOf(id), false, `${id}: a refusal comes before the marker`);
			assert.ok(!JSON.stringify(await failureOf(id)).includes(KEY), `${id}: the failure file holds no key`);
		}
		assert.equal(server.requests.length, 0, "nothing was sent");
	} finally {
		await server.close();
		await world.dispose();
	}
});

test("api-call: a provider that echoes the key in its error text does not put it into the answer file", async () => {
	const { world, server } = await withKeyedWorld((request) => ({ status: 401, body: JSON.stringify({ error: { message: `Incorrect API key provided: ${request.headers.authorization?.slice(7)}`, code: "invalid_api_key" } }) }));
	try {
		await world.adapter.start(startInput(world));
		const store = world.store("exec-1");
		assert.equal(await runApiCall(apiFiles(store.dir), callPorts(world.credentials)), "answered");
		store.startRunner();
		store.finish(0);
		const text = await everyText(store.dir);
		assert.ok(!text.includes(KEY) && !text.includes(KEY_MIDDLE));
		const collected = await world.adapter.collectResult("exec-1");
		assert.match(JSON.stringify(collected.outcome), /EnvironmentFailed: HTTP 401/u);
		assert.ok(!JSON.stringify(collected).includes(KEY_MIDDLE));
	} finally {
		await server.close();
		await world.dispose();
	}
});

test("api-call: a connection that is refused is a proof that nothing was sent (died, no spend); a redirect is never followed", async () => {
	const dead = await startFakeApi(() => "hang");
	const deadUrl = dead.url;
	await dead.close();
	const target = await startFakeApi(() => ({ status: 200, body: "{}" }));
	const redirecting = await startFakeApi(() => ({ status: 302, headers: { Location: `${target.url}/stolen` }, body: "" }));
	const refused = await makeApiWorld({ openai: { baseUrl: deadUrl } });
	const redirected = await makeApiWorld({ openai: { baseUrl: redirecting.url } });
	try {
		await refused.adapter.start(startInput(refused, { allowance: { tokens: 50_000, cost: 0.5 } }));
		const store = refused.store("exec-1");
		assert.equal(await runApiCall(apiFiles(store.dir), callPorts(refused.credentials)), "not_sent");
		store.startRunner();
		store.finish(0);
		const collected = await refused.adapter.collectResult("exec-1");
		assert.equal(collected.outcome.status, "died");
		assert.equal(collected.usage.costEstimate, 0);

		await redirected.adapter.start(startInput(redirected, { allowance: { tokens: 50_000, cost: 0.5 } }));
		const second = redirected.store("exec-1");
		assert.equal(await runApiCall(apiFiles(second.dir), callPorts(redirected.credentials)), "unclear");
		assert.equal(target.requests.length, 0, "the redirect target never saw the request, and so never saw the key");
		second.startRunner();
		second.gone = true;
		assert.equal((await redirected.adapter.collectResult("exec-1")).outcome.status, "unclear");
	} finally {
		await redirecting.close();
		await target.close();
		await refused.dispose();
		await redirected.dispose();
	}
});

// ----------------------------------------------------------------------------------------------------------- the store and the settings

test("the key's name is in the known secrets of the worker, so an artifact that holds it is masked", async () => {
	const store = memoryCredentials({ [CREDENTIAL_OPENAI_KEY]: KEY });
	const known = await knownSecretValues(store, [], {});
	assert.ok(known.includes(KEY));
	assert.equal(maskKnownValues(`the key ${KEY} here`, known), "the key [redacted] here");
	assert.equal(CREDENTIAL_OPENAI_KEY, "openai-key");
});

test("the settings of the OpenAI adapter hold no key: the credential is named, never given; an `apiKey` in the block is dropped", () => {
	const settings = parseWorkerSettings({
		machineId: "m1",
		name: "m",
		api: { baseUrl: "http://127.0.0.1:1" },
		temporal: { address: "127.0.0.1:1", tls: null },
		credentials: { prefix: "AgentFactory", scriptPath: "C:/release/factory/worker/credential-store.ps1" },
		rafHomes: ["C:/raf"],
		nodePath: "C:/node/node.exe",
		worktreesRoot: "C:/work",
		repositories: [{ url: "https://example.invalid/o/r.git", path: "C:/repo", remotes: { origin: "https://example.invalid/o/r.git" } }],
		openai: { prices: PRICES, apiKey: KEY, maxDiffBytes: 50_000 },
	});
	const wiring = openAiSettingsFor(settings, layoutOf("C:/factory"), "C:/release");
	assert.ok(wiring);
	assert.equal(wiring.provider.credential, "openai-key");
	assert.equal(wiring.core.maxDiffBytes, 50_000);
	assert.ok(!JSON.stringify(wiring).includes(KEY_MIDDLE), "an apiKey in the block does not travel");
	assert.equal(wiring.core.credentials?.prefix, "AgentFactory");
	assert.equal(openAiSettingsFor(parseWorkerSettings({ ...JSON.parse(JSON.stringify(settings)) as object }), layoutOf("C:/factory"), "C:/release")?.provider.baseUrl, "https://api.openai.com");
});
