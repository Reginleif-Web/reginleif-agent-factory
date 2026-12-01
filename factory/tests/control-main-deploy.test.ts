// The server processes are not compose services (deployment.md "Starting the API", "Starting the Control Worker"): the API and the
// Control Worker run on the host and read their own password file from AF_SECRETS_DIR. This test pins that shape: compose gains no
// service for them, no compose service other than the database mounts the passwords of af_api and af_control, and the two process
// entry files read exactly their own password file and no password from the environment.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), "utf8");

/** service name -> the secrets it mounts, from the text of compose.yml (the `services:` block, two-space service names, `secrets:` lists). */
const servicesOf = (compose: string): Map<string, string[]> => {
	const services = new Map<string, string[]>();
	const block = compose.slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nvolumes:\n"));
	let current: string | undefined;
	let inSecrets = false;
	for (const line of block.split(/\r?\n/)) {
		const name = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
		if (name) { current = name[1]; services.set(current as string, []); inSecrets = false; continue; }
		if (current === undefined) continue;
		if (/^ {4}secrets:\s*$/.test(line)) { inSecrets = true; continue; }
		if (/^ {4}\S/.test(line)) inSecrets = false;
		const item = /^ {6}- (\S+)\s*$/.exec(line);
		if (inSecrets && item) services.get(current)?.push(item[1] as string);
	}
	return services;
};

describe("the server processes beside the compose stack", () => {
	const services = servicesOf(read("../deploy/compose.yml"));

	it("compose has the database, Temporal and the proxy only: no service for the API or the Control Worker", () => {
		assert.deepEqual([...services.keys()].sort(), ["postgres", "proxy", "temporal", "temporal-setup", "temporal-ui"]);
	});

	it("the passwords of af_api and af_control are mounted by the database service alone", () => {
		for (const secret of ["af_api", "af_control"]) {
			assert.deepEqual([...services].filter(([, mounted]) => mounted.includes(secret)).map(([name]) => name), ["postgres"], secret);
		}
	});

	it("each process reads its own password file and no password from the environment", () => {
		const control = read("../control/index.ts") + read("../control/main.ts");
		const api = read("../api/main.ts");
		assert.match(control, /join\(secretsDir, "af_control"\)/);
		assert.ok(!/af_api|af_migrator|af_backup|af_bootstrap|af_reader/.test(control), "the Control Worker names no other role's secret");
		assert.match(api, /join\(secretsDir, "af_api"\)/);
		assert.ok(!/af_control|af_migrator|af_backup|af_bootstrap|af_reader/.test(api), "the API names no other role's secret");
		for (const source of [control, api]) assert.ok(!/process\.env\.\w*(PASSWORD|SECRET(?!S_DIR))\w*/i.test(source), "no password variable");
	});
});
