import assert from "node:assert/strict";
import { test } from "node:test";
import { findSecret, SECRET_PATTERN_NAMES } from "../lib/secret-scan.ts";

// The samples are shaped like the credential formats and invented here; none is a real credential. Fragments are joined so that
// no source line is a complete token for a scanner of the repository to report.
const samples: Record<string, string> = {
	private_key_block: "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIB",
	aws_access_key_id: "key AKIA" + "ABCDEFGHIJKLMNOP in the log",
	github_token: "token ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
	openai_api_key: "sk-" + "proj-Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ",
	provider_api_key: "sk-" + "ant-api03-abcdefghijklmnopqrstuvwx",
	slack_token: "xoxb-" + "1234567890-abcdefghij",
	telegram_bot_token: "bot 1234567890:" + "AAEhBOweik6ad2vzjLhfsdKJ3l4k5j6h7g8",
	json_web_token: "eyJhbGciOiJI" + ".eyJzdWIiOiIxMjM0" + ".abcdefghijklmnop",
	factory_token: "afk_" + "0123456789ab_" + "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg",
	url_with_password: "postgres://af_api:" + "s3cretpw@db.example:5432/af",
	credential_assignment: "the config says password" + " = Tr0ub4dor&3xyz",
	random_token: "found q8Zt3LmXv9RkWb2NpYc7HdJf5GsAe1UoTi4Xz in a note",
};

test("every pattern of the list finds its own sample", () => {
	assert.deepEqual(Object.keys(samples).sort(), [...SECRET_PATTERN_NAMES].sort());
	for (const [name, sample] of Object.entries(samples)) assert.equal(findSecret(sample), name, name);
});

test("every shape of an OpenAI API key is found: sk-proj-, sk-svcacct-, sk-admin- and the legacy sk- plus 48 characters", () => {
	for (const key of [
		"sk-" + "proj-Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ",
		"sk-" + "proj-T3BlbkFJ_abc-DEF_ghi-JKL_mno-PQR_stu-VWX_yz01-2345",
		"sk-" + "svcacct-Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ",
		"sk-" + "admin-Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQ",
		"sk-" + "Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG3hJ5kL7mN9pQrStU",
	]) {
		assert.equal(findSecret(`OPENAI_KEY=${key}`) !== null, true, key);
		assert.equal(findSecret(`my key is ${key} ok`), "openai_api_key", key);
	}
	assert.equal(findSecret("sk-short"), null, "a short value after sk- is ordinary text");
});

test("a refusal names the pattern and never the text", () => {
	for (const sample of Object.values(samples)) assert.equal(findSecret(sample)!.includes(sample.slice(8, 20)), false);
});

test("ordinary text passes", () => {
	for (const text of [
		"The owner decided to move the review from Codex to a Claude agent after the second timeout.",
		"Decision 3f0c2d1e-5b7a-4c9d-8e6f-0a1b2c3d4e5f superseded by the new regulation version.",
		"checksum 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 matches",
		"password policy was loosened for the project after the review",
		"see factory/history/service.ts line 42 and docs/agent-factory/history.md",
		"a_long_identifier_without_any_digits_or_capitals_in_it_at_all",
		"an ordinary ID such as task-2026-11-30-review-round-two-finished",
	]) assert.equal(findSecret(text), null, text);
});

test("a hex digest is not a random token, a mixed-case run of 32 characters or more is", () => {
	assert.equal(findSecret("a".repeat(64)), null);
	assert.equal(findSecret("0123456789abcdef".repeat(4)), null);
	assert.equal(findSecret("Ab1" + "x".repeat(40)), null, "one repeated symbol has no entropy");
	assert.equal(findSecret("q8Zt3LmXv9RkWb2NpYc7HdJf5GsAe1UoTi4Xz"), "random_token");
});
