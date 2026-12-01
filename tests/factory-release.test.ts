import { describe, expect, test } from "bun:test";

import { checkPins, installRelease, layoutOf, readPointer, releaseDirOf, rollbackRelease, verifyRelease } from "../src/factory-release.js";
import { COMMIT_A, COMMIT_B, createFactoryWorld, seedSource, SOURCE_FILES, WORLD_ROOT } from "./fakes/factory-world.js";

const COMMIT_C = "c".repeat(40);
const RELEASE_A = `${WORLD_ROOT}/releases/${COMMIT_A}`;
const RELEASE_B = `${WORLD_ROOT}/releases/${COMMIT_B}`;
const POINTER = `${WORLD_ROOT}/current.json`;

const installed = async (commit: string, world = createFactoryWorld()) => {
	world.setHead(commit);
	const result = await installRelease(world.runtime);
	if (!result.ok) throw new Error(result.error.message);
	return { world, result: result.value };
};

describe("pin-check", () => {
	test("exact versions that match the lock are accepted", () => {
		expect(checkPins(SOURCE_FILES)).toEqual([]);
	});

	test("a range, a missing or invalid manifest and a lock mismatch are named", () => {
		const range = { ...SOURCE_FILES, "package.json": JSON.stringify({ dependencies: { "left-pad": "^1.3.0" } }) };
		expect(checkPins(range)).toContain("package.json:range:left-pad@^1.3.0");
		expect(checkPins({ "package-lock.json": SOURCE_FILES["package-lock.json"]! })).toContain("package.json:missing");
		expect(checkPins({ "package.json": SOURCE_FILES["package.json"]! })).toContain("package-lock.json:missing");
		expect(checkPins({ ...SOURCE_FILES, "package.json": "{" })).toContain("package.json:invalid");
		expect(checkPins({ ...SOURCE_FILES, "package-lock.json": "{" })).toContain("package-lock.json:invalid");
		const mismatch = { ...SOURCE_FILES, "package-lock.json": JSON.stringify({ packages: { "node_modules/left-pad": { version: "1.2.0" } } }) };
		expect(checkPins(mismatch)).toContain("package-lock.json:mismatch:left-pad");
	});

	test("a floating, untagged or undigested image is named; a variable image too", () => {
		const digest = `sha256:${"0".repeat(64)}`;
		const compose = (image: string) => ({ ...SOURCE_FILES, "deploy/compose.yml": `services:\n  db:\n    image: ${image}\n` });
		expect(checkPins(compose(`postgres:16@${digest}`))).toEqual([]);
		expect(checkPins(compose("postgres:16"))).toContain("deploy/compose.yml:unpinned-image:postgres:16");
		expect(checkPins(compose(`postgres:latest@${digest}`))).toContain(`deploy/compose.yml:latest-image:postgres:latest@${digest}`);
		expect(checkPins(compose("${DB_IMAGE}"))).toContain("deploy/compose.yml:variable-image:${DB_IMAGE}");
	});

	test("outside the digest-pinned compose file a tag is enough, but not latest or no tag", () => {
		const other = (image: string) => ({ ...SOURCE_FILES, "docker-compose.dev.yml": `services:\n  a:\n    image: ${image}\n` });
		expect(checkPins(other("redis:7"))).toEqual([]);
		expect(checkPins(other("redis:latest"))).toContain("docker-compose.dev.yml:latest-image:redis:latest");
		expect(checkPins(other("redis"))).toContain("docker-compose.dev.yml:untagged-image:redis");
	});

	test("a Dockerfile FROM follows the same rule and skips scratch and earlier stages", () => {
		const docker = (text: string) => ({ ...SOURCE_FILES, Dockerfile: text });
		expect(checkPins(docker("FROM node:24 AS build\nFROM scratch\nFROM build\n"))).toEqual([]);
		expect(checkPins(docker("FROM node\n"))).toContain("Dockerfile:untagged-image:node");
		expect(checkPins(docker("FROM node:latest\n"))).toContain("Dockerfile:latest-image:node:latest");
	});
});

describe("release-checksum", () => {
	test("a fresh install verifies clean", async () => {
		const { world } = await installed(COMMIT_A);
		expect(await verifyRelease(world.runtime, RELEASE_A)).toEqual([]);
	});

	test("a changed file is named", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.seed(`${RELEASE_A}/factory/index.ts`, "tampered\n");
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("changed:factory/index.ts");
	});

	test("a missing file is named", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.files.delete(`${RELEASE_A}/factory/index.ts`);
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("missing:factory/index.ts");
	});

	test("an extra file is named", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.seed(`${RELEASE_A}/factory/planted.ts`, "x\n");
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("extra:factory/planted.ts");
	});

	test("a missing manifest, a manifest of another commit and missing dependencies are named", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.files.delete(`${RELEASE_A}/factory/node_modules/.package-lock.json`);
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("nodeModules:missing");
		const manifest = world.harness.fs.files.get(`${RELEASE_A}/manifest.json`) as string;
		world.harness.fs.seed(`${RELEASE_A}/manifest.json`, manifest.replace(COMMIT_A, COMMIT_B));
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("manifest:commit");
		world.harness.fs.files.delete(`${RELEASE_A}/manifest.json`);
		expect(await verifyRelease(world.runtime, RELEASE_A)).toContain("manifest:missing");
	});
});

describe("install", () => {
	test("first install writes the files, the manifest and the pointer, and runs npm ci for production only", async () => {
		const { world, result } = await installed(COMMIT_A);
		expect(result).toEqual({ commit: COMMIT_A, previous: null, changed: true, releaseDir: RELEASE_A });
		expect(world.harness.fs.files.has(`${RELEASE_A}/factory/worker/main.ts`)).toBe(true);
		expect(world.harness.fs.files.has(`${RELEASE_A}/manifest.json`)).toBe(true);
		expect(await readPointer(world.runtime, layoutOf(world.runtime))).toEqual({ commit: COMMIT_A, previous: null });
		expect(world.calls).toContain("npm ci --omit=dev");
	});

	test("a second install of the same commit changes nothing and writes nothing", async () => {
		const { world } = await installed(COMMIT_A);
		const operations = world.harness.fs.operations.length;
		const again = await installRelease(world.runtime);
		expect(again).toEqual({ ok: true, value: { commit: COMMIT_A, previous: null, changed: false, releaseDir: RELEASE_A } });
		expect(world.harness.fs.operations.length).toBe(operations);
		expect(world.calls.filter((call) => call.startsWith("npm"))).toHaveLength(1);
	});

	test("a damaged release of the same commit is rebuilt", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.seed(`${RELEASE_A}/factory/index.ts`, "tampered\n");
		const again = await installRelease(world.runtime);
		expect(again.ok && again.value.changed).toBe(true);
		expect(await verifyRelease(world.runtime, RELEASE_A)).toEqual([]);
	});

	test("a new commit keeps the old one as previous and the one before it is pruned", async () => {
		const { world } = await installed(COMMIT_A);
		world.setHead(COMMIT_B);
		const second = await installRelease(world.runtime);
		expect(second.ok && second.value).toMatchObject({ commit: COMMIT_B, previous: COMMIT_A, changed: true });
		expect(world.harness.fs.files.has(`${RELEASE_A}/manifest.json`)).toBe(true);
		world.setHead(COMMIT_C);
		const third = await installRelease(world.runtime);
		expect(third.ok && third.value).toMatchObject({ commit: COMMIT_C, previous: COMMIT_B });
		expect(world.harness.fs.files.has(`${RELEASE_A}/manifest.json`)).toBe(false);
		expect(world.harness.fs.files.has(`${RELEASE_B}/manifest.json`)).toBe(true);
	});

	test("the release the running executor started from is not pruned", async () => {
		const { world } = await installed(COMMIT_A);
		world.harness.fs.seed(`${WORLD_ROOT}/executor.json`, `${JSON.stringify({ pid: 1, pidCreated: "x", commit: COMMIT_A, startedAt: "t" })}\n`);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		world.setHead(COMMIT_C);
		await installRelease(world.runtime);
		expect(world.harness.fs.files.has(`${RELEASE_A}/manifest.json`)).toBe(true);
	});

	test("an install that is switched back to an intact older commit only moves the pointer", async () => {
		const { world } = await installed(COMMIT_A);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		world.setHead(COMMIT_A);
		const back = await installRelease(world.runtime);
		expect(back.ok && back.value).toMatchObject({ commit: COMMIT_A, previous: COMMIT_B, changed: true });
		expect(world.calls.filter((call) => call.startsWith("npm"))).toHaveLength(2);
	});

	test("a dirty factory folder is refused before anything is written", async () => {
		const world = createFactoryWorld();
		world.setDirty(" M factory/index.ts\n");
		const result = await installRelease(world.runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-git" } });
		expect(world.harness.fs.files.has(POINTER)).toBe(false);
		expect(world.calls.some((call) => call.startsWith("npm"))).toBe(false);
	});

	test("an old Node is refused", async () => {
		const world = createFactoryWorld();
		world.setNode("v22.3.0\n");
		expect(await installRelease(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-node" } });
	});

	test("a pin violation leaves nothing behind", async () => {
		const world = createFactoryWorld("linux", { source: false });
		seedSource(world.harness, { ...SOURCE_FILES, "package.json": JSON.stringify({ dependencies: { "left-pad": "^1.3.0" } }) });
		const result = await installRelease(world.runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-unpinned" } });
		expect([...world.harness.fs.files.keys()].some((path) => path.startsWith(WORLD_ROOT))).toBe(false);
		expect(world.calls.some((call) => call.startsWith("npm"))).toBe(false);
	});

	test("a failed npm ci removes the half-built release and keeps the old pointer", async () => {
		const { world } = await installed(COMMIT_A);
		world.setHead(COMMIT_B);
		world.setNpmFails(true);
		const result = await installRelease(world.runtime);
		expect(result).toMatchObject({ ok: false, error: { code: "factory-install" } });
		expect([...world.harness.fs.files.keys()].some((path) => path.startsWith(RELEASE_B))).toBe(false);
		expect(await readPointer(world.runtime, layoutOf(world.runtime))).toEqual({ commit: COMMIT_A, previous: null });
	});

	test("node_modules and tests of the source folder are not copied", async () => {
		const world = createFactoryWorld();
		seedSource(world.harness, { "node_modules/x/index.js": "x\n", "tests/a.test.ts": "x\n" });
		await installed(COMMIT_A, world);
		const copied = [...world.harness.fs.files.keys()].filter((path) => path.startsWith(`${RELEASE_A}/factory/`));
		expect(copied.some((path) => path.includes("/tests/") || path.includes("/node_modules/x/"))).toBe(false);
	});

	test("the release folder name is the commit", () => {
		const world = createFactoryWorld();
		expect(releaseDirOf(layoutOf(world.runtime), COMMIT_A)).toBe(RELEASE_A);
	});
});

describe("rollback", () => {
	test("swaps current and previous", async () => {
		const { world } = await installed(COMMIT_A);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		const back = await rollbackRelease(world.runtime);
		expect(back).toEqual({ ok: true, value: { commit: COMMIT_A, previous: COMMIT_B, changed: true, releaseDir: RELEASE_A } });
		expect(await readPointer(world.runtime, layoutOf(world.runtime))).toEqual({ commit: COMMIT_A, previous: COMMIT_B });
		const forward = await rollbackRelease(world.runtime);
		expect(forward.ok && forward.value.commit).toBe(COMMIT_B);
	});

	test("refuses when nothing is installed or there is no previous release", async () => {
		const world = createFactoryWorld();
		expect(await rollbackRelease(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-not-installed" } });
		await installed(COMMIT_A, world);
		expect(await rollbackRelease(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-no-previous" } });
	});

	test("refuses a previous release that fails its checksums and leaves the pointer alone", async () => {
		const { world } = await installed(COMMIT_A);
		world.setHead(COMMIT_B);
		await installRelease(world.runtime);
		world.harness.fs.seed(`${RELEASE_A}/factory/index.ts`, "tampered\n");
		expect(await rollbackRelease(world.runtime)).toMatchObject({ ok: false, error: { code: "factory-corrupt" } });
		expect(await readPointer(world.runtime, layoutOf(world.runtime))).toEqual({ commit: COMMIT_B, previous: COMMIT_A });
	});
});
