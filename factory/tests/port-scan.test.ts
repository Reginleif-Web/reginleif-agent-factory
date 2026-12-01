// "A port chosen free is taken before it is bound": a raw freePort() is free only at the moment it returns. Every place that
// needs a host port goes through deploy/port-retry.ts (ANY_PORT, claimPort + upOnFreePort, or listen(0) read back), so this
// scan fails when a new raw call or a fixed listen port appears anywhere else.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = join("tests", "port-scan.test.ts");
// The definition of freePort and the mechanism that wraps it: the only files that may name it.
const MECHANISM = new Set([join("deploy", "lib.ts"), join("deploy", "port-retry.ts")]);

const sources = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
		const path = join(dir, entry.name);
		return entry.isDirectory() ? sources(path) : entry.name.endsWith(".ts") ? [path] : [];
	});

// Comments and strings are not code: a line that only talks about freePort is not a call.
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const offenders = (pattern: RegExp, allowed: ReadonlySet<string>): string[] =>
	sources(ROOT)
		.map((path) => relative(ROOT, path))
		.filter((path) => path !== SELF && !allowed.has(path))
		.filter((path) => pattern.test(code(readFileSync(join(ROOT, path), "utf8"))))
		.map((path) => path.split(sep).join("/"));

describe("host ports are chosen only through deploy/port-retry.ts", () => {
	it("no file but the mechanism names freePort", () => {
		assert.deepEqual(offenders(/\bfreePort\b/, MECHANISM), [], "use ANY_PORT, claimPort() with upOnFreePort(), or listen(0) (deploy/port-retry.ts)");
	});

	it("no server listens on a fixed port", () => {
		assert.deepEqual(offenders(/\.listen\(\s*[1-9]\d*\b/, new Set()), [], "listen(0) and read the bound port back");
	});

	it("the scan sees a raw call (it can fail)", () => {
		assert.ok(/\bfreePort\b/.test(code("const port = await freePort();")));
		assert.ok(!/\bfreePort\b/.test(code("// freePort() is raw\nconst a = 1;")));
	});
});
