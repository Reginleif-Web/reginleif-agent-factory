// deploy/proxy/certs.ts without Docker: where a worker's key may be written (F8) and the registry and allowlist the proxy
// reads (F2/F3, F5). The proxy itself refusing a certificate that is not on the list is proven against the real Envoy in
// proxy.test.ts.
import assert from "node:assert/strict";
import { spawnSyncHidden as spawnSync } from "../process-hygiene/hidden-process.ts";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { allowedWorkers, declareQueueGateway, readRegistry, revokeWorker, writeAllowlist, writeCa, writeWorker } from "../deploy/proxy/certs.ts";
import { disposeScratch, makeScratch } from "./scratch.ts";

const CERTS = fileURLToPath(new URL("../deploy/proxy/certs.ts", import.meta.url));

describe("proxy certs", { concurrency: false }, () => {
	let scratch: Awaited<ReturnType<typeof makeScratch>> | undefined;
	let caDir = "";
	let outRoot = "";

	// The identities in the allowlist file the proxy reads (comment lines left out).
	const allowFile = (): string[] =>
		readFileSync(join(caDir, "workers.allow"), "utf8")
			.split("\n")
			.filter((line) => line !== "" && !line.startsWith("#"));
	const keysIn = (dir: string): string[] => readdirSync(dir).filter((name) => name.endsWith(".key"));

	before(async () => {
		scratch = await makeScratch("af-proxy-certs-");
		caDir = join(scratch.path, "ca");
		outRoot = join(scratch.path, "out");
		writeCa(caDir);
	});

	after(async () => {
		await disposeScratch(scratch);
	});

	it("F8: a worker's key is never written into the CA directory, nor below it; the CA directory holds ca.key only", () => {
		assert.throws(() => writeWorker(caDir, "a1", caDir), /CA directory/);
		assert.throws(() => writeWorker(caDir, "a1", join(caDir, "workers")), /CA directory/);
		assert.deepEqual(keysIn(caDir), ["ca.key"], "only the CA's own key is in the CA directory");
		assert.equal(readRegistry(caDir).issued.length, 0, "a refused issue registers nothing");
	});

	it("F8: the command line requires --out and writes nothing to the CA directory without it", () => {
		const result = spawnSync(process.execPath, [CERTS, "worker", "--dir", caDir, "--id", "a2"], { encoding: "utf8" });
		assert.notEqual(result.status, 0, "worker without --out must fail");
		assert.match(`${result.stderr}${result.stdout}`, /--out/);
		assert.deepEqual(keysIn(caDir), ["ca.key"]);
	});

	it("a worker is registered when issued and the allowlist names exactly the issued, unrevoked ids", () => {
		assert.deepEqual(allowFile(), [], "a fresh CA accepts nobody");
		writeWorker(caDir, "w-one", join(outRoot, "w-one"));
		assert.deepEqual(allowFile(), ["w-one"]);
		assert.deepEqual(keysIn(join(outRoot, "w-one")), ["worker-w-one.key"]);
	});

	it("without a queue gateway a second live worker id is refused, naming revoke, and nothing is written or listed", () => {
		// The second machine's registration is refused 409 queue_isolation_required (D28); its certificate must not exist.
		assert.throws(() => writeWorker(caDir, "w-two", join(outRoot, "w-two")), /revoke/);
		assert.equal(existsSync(join(outRoot, "w-two")), false, "no key file was written for the refused id");
		assert.deepEqual(allowFile(), ["w-one"]);
		assert.deepEqual(allowedWorkers(readRegistry(caDir)), ["w-one"]);
		// A hand-edited registry with two live ids is refused by the allowlist command too.
		const file = join(caDir, "workers.json");
		const saved = readFileSync(file, "utf8");
		const registry = JSON.parse(saved) as { issued: unknown[] };
		registry.issued.push({ id: "w-hand", issuedAt: "x", notAfter: "x" });
		writeFileSync(file, JSON.stringify(registry));
		assert.throws(() => writeAllowlist(caDir), /revoke/);
		assert.deepEqual(allowFile(), ["w-one"], "the allowlist the proxy reads was not rewritten");
		writeFileSync(file, saved);
	});

	it("a renewal under a new id with --replaces revokes the old id in the same write", () => {
		assert.throws(() => writeWorker(caDir, "w-x", join(outRoot, "w-x"), new Date(), "not-live"), /not a live worker id/);
		writeWorker(caDir, "w-two", join(outRoot, "w-two"), new Date(), "w-one");
		assert.deepEqual(allowFile(), ["w-two"]);
		assert.deepEqual(allowedWorkers(readRegistry(caDir)), ["w-two"]);
	});

	it("a declared queue gateway lifts the single-worker rule", () => {
		declareQueueGateway(caDir);
		writeWorker(caDir, "w-three", join(outRoot, "w-three"));
		assert.deepEqual(allowFile(), ["w-three", "w-two"]);
	});

	it("revoking removes the id from the allowlist, refuses a second revoke and a new certificate of the same id", () => {
		const remaining = revokeWorker(caDir, "w-three");
		assert.deepEqual(remaining, ["w-two"]);
		assert.deepEqual(allowFile(), ["w-two"]);
		assert.throws(() => revokeWorker(caDir, "w-three"), /already revoked/);
		assert.throws(() => revokeWorker(caDir, "never-issued"), /no worker certificate/);
		assert.throws(() => writeWorker(caDir, "w-three", join(outRoot, "w-three-again")), /revoked/);
		assert.equal(existsSync(join(outRoot, "w-three-again")), false, "nothing was written for the revoked id");
	});

	it("the allowlist is rewritten from the registry (a CA made before the registry has no list)", () => {
		const ids = writeAllowlist(caDir);
		assert.deepEqual(ids, allowedWorkers(readRegistry(caDir)));
		assert.deepEqual(ids, ["w-two"]);
	});
});
