// The test stacks do not fsync (tests/compose.test.yml); a production stack still does.
//
// Why a check of its own: the file replaces `command` and POSTGRES_INITDB_ARGS of the postgres service as a whole (compose
// replaces a list; it does not append), so a later change of those two values in compose.yml would silently be undone for every
// test stack, and a test stack would stop running what production runs. And the other direction: the file must never reach a
// production stack. Both are read from `docker compose config`, so no container is started.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { newRunId, ownedComposeArgs, run } from "../deploy/lib.ts";
import { TEST_COMPOSE_FILES } from "./compose-files.ts";
import "./helpers.ts";

interface PostgresConfig {
	readonly command: readonly string[];
	readonly environment: Readonly<Record<string, string>>;
}

// The merged postgres service for the given extra compose files (an empty list: production). `config` only renders the files:
// the secret files need not exist and nothing is created.
const postgresConfig = async (composeFiles: readonly string[]): Promise<PostgresConfig> => {
	const runId = newRunId();
	const result = await run("docker", ownedComposeArgs(`af-test-fsync-${runId}`, runId, composeFiles, "config", "--format", "json"), {
		env: { AF_SECRETS_DIR: join(tmpdir(), "af-fsync-config-only"), AF_RUN_ID: runId },
	});
	assert.equal(result.code, 0, result.stderr);
	const { labels: _runLabels, ...service } = (JSON.parse(result.stdout) as { services: { postgres: PostgresConfig & { labels?: unknown } } }).services.postgres;
	return service;
};

describe("fsync in test stacks", () => {
	it("the test stack's files are production plus exactly `-c fsync=off` and `initdb --no-sync`", async () => {
		// Fails when the test stack loses the file: the file must exist and must change the merged service.
		assert.ok(TEST_COMPOSE_FILES.length > 0 && TEST_COMPOSE_FILES.every((file) => existsSync(file)), `the test stack's files exist: ${TEST_COMPOSE_FILES.join(", ")}`);
		const production = await postgresConfig([]);
		const test = await postgresConfig(TEST_COMPOSE_FILES);
		assert.deepEqual(test.command, [...production.command, "-c", "fsync=off"]);
		assert.equal(test.environment.POSTGRES_INITDB_ARGS, `${production.environment.POSTGRES_INITDB_ARGS} --no-sync`);
		// Nothing else of the service differs: the file changes those two values only.
		assert.deepEqual({ ...test.environment, POSTGRES_INITDB_ARGS: "" }, { ...production.environment, POSTGRES_INITDB_ARGS: "" });
	});

	it("production arguments never include the test file, and a test stack's arguments include exactly it", () => {
		const production = ownedComposeArgs("af-test-fsync-production", newRunId(), []);
		assert.deepEqual(production.filter((arg) => arg.includes("compose.test.yml")), [], production.join(" "));
		const test = ownedComposeArgs("af-test-fsync-test", newRunId(), TEST_COMPOSE_FILES);
		assert.deepEqual(test.filter((arg) => arg.includes("compose.test.yml")), [...TEST_COMPOSE_FILES]);
	});

	it("a production stack keeps fsync and initdb's sync", async () => {
		const production = await postgresConfig([]);
		assert.ok(!production.command.some((part) => part.includes("fsync")), production.command.join(" "));
		assert.ok(!(production.environment.POSTGRES_INITDB_ARGS ?? "").includes("--no-sync"), production.environment.POSTGRES_INITDB_ARGS);
	});
});
